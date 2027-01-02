import { McpServer } from "@modelcontextprotocol/server";
import { existsSync, openAsBlob } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { consumeConfirmation, createConfirmation, requireConfirmation } from "../safety/confirmation.js";
import { toolOutputSchema, toolResult } from "../util/output.js";
import { prepareWritePath, writeContents } from "../util/paths.js";
import {
  auditedWrite,
  destructiveAnnotations,
  errorMessage,
  instanceClient,
  instanceDataRoot,
  readAnnotations,
  sourceFile,
  toolError,
  writeAnnotations,
} from "./shared.js";

const instanceInput = z.string().min(1).max(63).optional();

function sensitiveSettingKeys(settings: Record<string, unknown>): string[] {
  const sensitive = [
    "smtp", "s3", "oauth2", "mfa", "otp", "auth", "password", "secret",
    "token", "email", "backup", "cors", "batch", "security",
    "meta", "ratelimit", "trustedproxy", "logs",
  ];
  return Object.keys(settings).filter((key) => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return sensitive.some((needle) => normalized.includes(needle));
  });
}

async function dataRoot(config: AppConfig, instanceName: string): Promise<string> {
  return instanceDataRoot(
    config,
    instanceName,
    "PB_MCP_DATA_DIR (or instance dataDir) is required for M5 backup file operations.",
    true,
  );
}

export function registerAdminTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (!config.toolsets.includes("admin")) return;
  if (!Object.values(config.instances).some((instance) => instance.mode === "admin")) return;

  server.registerTool(
    "pb_settings_get",
    {
      description: "Get PocketBase application settings with secret-like fields redacted.",
      inputSchema: z.object({ instance: instanceInput }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const settings = await client.read(() => client.pb.settings.getAll());
        return toolResult(`PocketBase settings (instance "${name}")`, settings);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_settings_update",
    {
      description: "Update PocketBase settings. Never send redacted placeholders back; fields omitted remain unchanged.",
      inputSchema: z.object({
        instance: instanceInput,
        settings: z.record(z.string(), z.unknown()),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, settings, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (JSON.stringify(settings).includes("[REDACTED]")) {
          throw new Error("Redacted setting placeholders must not be sent back. Fetch live settings first.");
        }
        if (dry_run) {
          return toolResult("Settings update dry run", {
            action: "update",
            settings,
            sensitiveKeys: sensitiveSettingKeys(settings),
            wouldMutate: true,
          });
        }
        const sensitiveKeys = sensitiveSettingKeys(settings);
        if (sensitiveKeys.length > 0) {
          const pending = await requireConfirmation({
            stateDir: config.stateDir,
            secret: config.confirmationSecret,
            token: confirm_token,
            instance: name,
            action: "pb_settings_update",
            args: { settings },
            preview: { sensitiveKeys },
            message: "Sensitive settings change preview; call again with confirm_token.",
          });
          if (pending) return pending;
        } else if (confirm_token) {
          throw new Error("confirm_token is only accepted for sensitive settings changes.");
        }
        return auditedWrite(config, client, name, "pb_settings_update", { settings }, () =>
          client.pb.settings.update(settings));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_settings_test_email",
    {
      description: "Send a test email through configured SMTP settings.",
      inputSchema: z.object({
        instance: instanceInput,
        collection: z.string().min(1).max(255),
        email: z.string().email(),
        template: z.enum(["verification", "password-reset", "email-change"]),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, email, template }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        return auditedWrite(
          config,
          client,
          name,
          "pb_settings_test_email",
          { collection, email, template },
          () => client.pb.settings.testEmail(collection, email, template),
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_settings_test_s3",
    {
      description: "Test configured S3 storage or backup connectivity.",
      inputSchema: z.object({
        instance: instanceInput,
        filesystem: z.enum(["storage", "backups"]).default("storage"),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, filesystem }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        return auditedWrite(
          config,
          client,
          name,
          "pb_settings_test_s3",
          { filesystem },
          () => client.pb.settings.testS3(filesystem),
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_settings_generate_apple_secret",
    {
      description: "Generate a short-lived Apple OAuth2 client secret JWT. Admin mode only with confirmation; returns a credential that must not be logged.",
      inputSchema: z.object({
        instance: instanceInput,
        clientId: z.string().min(1).max(255),
        teamId: z.string().min(1).max(255),
        keyId: z.string().min(1).max(255),
        privateKey: z.string().min(1).max(16_384),
        duration: z.number().int().min(1).max(15_777_000).default(15_552_000),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, clientId, teamId, keyId, privateKey, duration, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const args = { clientId, teamId, keyId, privateKey, duration };
        const preview = { clientId, teamId, keyId, duration };
        const pending = await requireConfirmation({
          stateDir: config.stateDir,
          secret: config.confirmationSecret,
          token: confirm_token,
          instance: name,
          action: "pb_settings_generate_apple_secret",
          args,
          preview,
          message: "Apple client secret generation preview; call again with confirm_token.",
        });
        if (pending) return pending;

        let generated: { secret: string };
        try {
          generated = await client.write(() =>
            client.pb.settings.generateAppleClientSecret(
              clientId,
              teamId,
              keyId,
              privateKey,
              duration,
            ));
        } catch (error) {
          const message = errorMessage(error);
          try {
            await appendAudit(config.stateDir, {
              instance: name,
              tool: "pb_settings_generate_apple_secret",
              arguments: args,
              outcome: "failure",
            });
          } catch (auditError) {
            return toolError(`${message} Audit logging also failed: ${errorMessage(auditError)}`);
          }
          return toolError(message);
        }

        await appendAudit(config.stateDir, {
          instance: name,
          tool: "pb_settings_generate_apple_secret",
          arguments: args,
          outcome: "success",
        });

        return {
          content: [{
            type: "text" as const,
            text: "Apple OAuth2 client secret (a credential, deliberately not redacted; do not log it): " +
              generated.secret,
          }],
          structuredContent: {
            summary: `Apple OAuth2 client secret generated (instance "${name}")`,
            data: {
              secret: generated.secret,
              clientId,
              teamId,
              keyId,
              duration,
            },
            truncated: false,
            truncationNotice: null,
            untrustedDataNotice: "This is an access credential; do not log or expose it.",
          },
        };
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_logs_list",
    {
      description: "List PocketBase logs with filtering and pagination.",
      inputSchema: z.object({
        instance: instanceInput,
        page: z.number().int().min(1).default(1),
        perPage: z.number().int().min(1).max(200).default(30),
        filter: z.string().max(20_000).optional(),
        filterParams: z.record(z.string(), z.unknown()).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, page, perPage, filter, filterParams }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (filterParams && !filter) throw new Error("filterParams require a filter.");
        const compiled = filter ? client.pb.filter(filter, filterParams) : undefined;
        const result = await client.read(() =>
          client.pb.logs.getList(page, perPage, compiled ? { filter: compiled } : undefined));
        return toolResult(`PocketBase logs (instance "${name}")`, result);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_log_get",
    {
      description: "Get one PocketBase log entry by ID.",
      inputSchema: z.object({
        instance: instanceInput,
        id: z.string().min(1).max(255),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, id }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const result = await client.read(() => client.pb.logs.getOne(id));
        return toolResult(`PocketBase log ${id} (instance "${name}")`, result);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_logs_stats",
    {
      description: "Get hourly PocketBase log statistics.",
      inputSchema: z.object({
        instance: instanceInput,
        filter: z.string().max(20_000).optional(),
        filterParams: z.record(z.string(), z.unknown()).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, filter, filterParams }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (filterParams && !filter) throw new Error("filterParams require a filter.");
        const compiled = filter ? client.pb.filter(filter, filterParams) : undefined;
        const result = await client.read(() =>
          client.pb.logs.getStats(compiled ? { filter: compiled } : undefined));
        return toolResult(`PocketBase log stats (instance "${name}")`, result);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_logs_truncate",
    {
      description: "Preview and delete all PocketBase logs. Admin mode and confirmation required.",
      inputSchema: z.object({
        instance: instanceInput,
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const first = await client.read(() =>
          client.pb.logs.getList(1, 1));
        const preview = { logCount: first.totalItems };
        if (dry_run) {
          return toolResult("Log truncate dry run", { action: "truncate", preview, wouldMutate: true });
        }
        if (!confirm_token) {
          return toolResult("Log truncate preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_logs_truncate",
              {},
              preview,
            ),
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_logs_truncate",
          {},
          preview,
        );
        return auditedWrite(config, client, name, "pb_logs_truncate", {}, () =>
          client.pb.logs.truncate());
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_crons_list",
    {
      description: "List registered PocketBase cron jobs.",
      inputSchema: z.object({ instance: instanceInput }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const result = await client.read(() => client.pb.crons.getFullList());
        return toolResult(`PocketBase cron jobs (instance "${name}")`, result);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_cron_run",
    {
      description: "Preview and run a registered PocketBase cron job immediately. Requires admin mode and confirmation.",
      inputSchema: z.object({
        instance: instanceInput,
        jobId: z.string().min(1).max(255),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, jobId, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const pending = await requireConfirmation({
          stateDir: config.stateDir,
          secret: config.confirmationSecret,
          token: confirm_token,
          instance: name,
          action: "pb_cron_run",
          args: { jobId },
          preview: { jobId },
          message: "Cron job run preview; call again with confirm_token.",
        });
        if (pending) return pending;
        return auditedWrite(config, client, name, "pb_cron_run", { jobId }, () =>
          client.pb.crons.run(jobId));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  if (config.toolsets.includes("sql")) {
  server.registerTool(
    "pb_sql_query",
    {
      description: "Execute raw superuser SQL. Every call requires confirmation and the full query is included in the preview.",
      inputSchema: z.object({
        instance: instanceInput,
        query: z.string().min(1).max(100_000),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, query, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const args = { query };
        const preview = { query, statementsCanChangeAnything: true };
        if (!confirm_token) {
          return toolResult("Raw SQL preview; call again with confirm_token.", {
            action: "execute",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_sql_query",
              args,
              preview,
            ),
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_sql_query",
          args,
          preview,
        );
        return auditedWrite(config, client, name, "pb_sql_query", {
          query: "[REDACTED]",
          queryLength: query.length,
        }, () =>
          client.pb.sql.run(query));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
  }

  server.registerTool(
    "pb_backups_list",
    {
      description: "List available PocketBase backup files.",
      inputSchema: z.object({ instance: instanceInput }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const result = await client.read(() => client.pb.backups.getFullList());
        return toolResult(`PocketBase backups (instance "${name}")`, result);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_create",
    {
      description: "Create a new PocketBase backup.",
      inputSchema: z.object({
        instance: instanceInput,
        basename: z.string().min(1).max(150).regex(/^[a-z0-9_-]+\.zip$/, "Use a lowercase backup filename ending in .zip."),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, basename }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        return auditedWrite(config, client, name, "pb_backup_create", { basename }, () =>
          client.pb.backups.create(basename));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_download",
    {
      description: "Download a backup into PB_MCP_DATA_DIR using a temporary internal file token. Overwriting an existing file requires confirmation.",
      inputSchema: z.object({
        instance: instanceInput,
        key: z.string().min(1).max(255),
        destinationPath: z.string().min(1).max(4096),
        overwrite: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, key, destinationPath, overwrite, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (key.includes("/") || key.includes("\\") || key.includes("\0")) {
          throw new Error("Backup key must be a single safe filename.");
        }
        const root = await dataRoot(config, name);
        const resolved = await prepareWritePath(root, destinationPath, "Destination must resolve inside PB_MCP_DATA_DIR.");
        const exists = existsSync(resolved);
        if (exists && !overwrite) {
          throw new Error(`Refusing to overwrite existing file "${resolved}".`);
        }
        if (exists && overwrite) {
          const pending = await requireConfirmation({
            stateDir: config.stateDir,
            secret: config.confirmationSecret,
            token: confirm_token,
            instance: name,
            action: "pb_backup_download",
            args: { key, destinationPath: resolved, overwrite },
            preview: { key, destinationPath: resolved, wouldOverwrite: true },
            message: "Backup download overwrite preview; call again with confirm_token.",
          });
          if (pending) return pending;
        } else if (confirm_token) {
          throw new Error("confirm_token is only accepted when overwriting an existing backup file.");
        }
        const token = await client.read(() => client.pb.files.getToken());
        const url = client.pb.backups.getDownloadURL(token, key);
        const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
        if (!response.ok) throw new Error(`PocketBase backup download returned HTTP ${response.status}.`);
        await writeContents(resolved, response.body ?? new Uint8Array(), overwrite);
        return toolResult(`Backup downloaded (instance "${name}")`, { key, path: await realpath(resolved) });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_upload",
    {
      description: "Upload a backup file from inside PB_MCP_DATA_DIR.",
      inputSchema: z.object({
        instance: instanceInput,
        sourcePath: z.string().min(1).max(4096),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, sourcePath, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        const source = await sourceFile(await dataRoot(config, name), sourcePath);
        const filename = source.resolved.split(/[\\/]/).at(-1) ?? "backup.zip";
        const backups = await client.read(() => client.pb.backups.getFullList());
        const preview = {
          sourcePath: source.resolved,
          filename,
          size: source.size,
          wouldOverwrite: backups.some((backup) => backup.key === filename),
        };
        if (dry_run) {
          return toolResult("Backup upload dry run", { action: "upload", preview, wouldMutate: true });
        }
        if (preview.wouldOverwrite) {
          const args = { sourcePath: source.resolved, filename };
          if (!confirm_token) {
            return toolResult("Backup upload preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_backup_upload",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_backup_upload",
            args,
            preview,
          );
        }
        const file = new File([await openAsBlob(source.resolved)], filename, { type: "application/zip" });
        return auditedWrite(config, client, name, "pb_backup_upload", { sourcePath: source.resolved, filename }, () =>
          client.pb.backups.upload({ file }));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_restore",
    {
      description: "Preview and restore a backup. This is destructive and requires confirmation; the server is expected to restart.",
      inputSchema: z.object({
        instance: instanceInput,
        key: z.string().min(1).max(255),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, key, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (key.includes("/") || key.includes("\\") || key.includes("\0")) {
          throw new Error("Backup key must be a single safe filename.");
        }
        const backups = await client.read(() => client.pb.backups.getFullList());
        const backup = backups.find((item) => item.key === key);
        if (!backup) throw new Error(`Backup "${key}" was not found.`);
        const preview = { key, size: backup.size, modified: backup.modified, restartsServer: true };
        const args = { key };
        if (!confirm_token) {
          return toolResult("Backup restore preview; call again with confirm_token.", {
            action: "restore",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_backup_restore",
              args,
              preview,
            ),
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_backup_restore",
          args,
          preview,
        );
        const result = await auditedWrite(config, client, name, "pb_backup_restore", args, () =>
          client.pb.backups.restore(key));
        if ("isError" in result && result.isError) return result;
        const deadline = Date.now() + 30_000;
        let healthy = false;
        while (Date.now() < deadline) {
          try {
            const health = await client.health();
            if (health.code === 200) {
              healthy = true;
              break;
            }
          } catch {
            // Restore may restart the server.
          }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
        }
        if (!healthy) {
          return toolError(
            `Backup restore request succeeded, but PocketBase did not become healthy within 30 seconds. Investigate the server and do not retry restore automatically.`,
          );
        }
        return result;
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_delete",
    {
      description: "Preview and delete one backup file.",
      inputSchema: z.object({
        instance: instanceInput,
        key: z.string().min(1).max(255),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, key, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance, "admin");
        if (key.includes("/") || key.includes("\\") || key.includes("\0")) {
          throw new Error("Backup key must be a single safe filename.");
        }
        const backups = await client.read(() => client.pb.backups.getFullList());
        const backup = backups.find((item) => item.key === key);
        if (!backup) throw new Error(`Backup "${key}" was not found.`);
        const preview = { key, size: backup.size, modified: backup.modified };
        const args = { key };
        if (!confirm_token) {
          return toolResult("Backup delete preview; call again with confirm_token.", {
            action: "delete",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_backup_delete",
              args,
              preview,
            ),
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_backup_delete",
          args,
          preview,
        );
        return auditedWrite(config, client, name, "pb_backup_delete", args, () =>
          client.pb.backups.delete(key));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
}
