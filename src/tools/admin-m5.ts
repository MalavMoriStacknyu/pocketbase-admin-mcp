import { McpServer } from "@modelcontextprotocol/server";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { consumeConfirmation, createConfirmation } from "../safety/confirmation.js";
import { toolOutputSchema, toolResult } from "../util/output.js";
import { isWithin, prepareWritePath } from "../util/paths.js";

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
const destructiveAnnotations = {
  ...writeAnnotations,
  destructiveHint: true,
} as const;

const instanceInput = z.string().min(1).max(63).optional();

function sensitiveSettingKeys(settings: Record<string, unknown>): string[] {
  const sensitive = [
    "smtp", "s3", "oauth2", "mfa", "otp", "auth", "password", "secret",
    "token", "email", "backup", "cors", "batch", "security",
  ];
  return Object.keys(settings).filter((key) => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return sensitive.some((needle) => normalized.includes(needle));
  });
}

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function instanceClient(
  clients: Map<string, PocketBaseClient>,
  instance?: string,
) {
  const name = instance ?? "default";
  const client = clients.get(name);
  if (!client) {
    throw new Error(
      `Unknown PocketBase instance "${name}". Configured instances: ${[...clients.keys()].join(", ")}.`,
    );
  }
  if (client.config.mode !== "admin") {
    throw new Error(`M5 admin tools require admin mode for instance "${name}".`);
  }
  return { name, client };
}

async function audited(
  config: AppConfig,
  client: PocketBaseClient,
  instance: string,
  tool: string,
  args: unknown,
  operation: () => Promise<unknown>,
) {
  let result: unknown;
  try {
    result = await client.write(operation);
  } catch (error) {
    const message = errorMessage(error);
    try {
      await appendAudit(config.stateDir, { instance, tool, arguments: args, outcome: "failure" });
    } catch (auditError) {
      return toolError(`${message} Audit logging also failed: ${errorMessage(auditError)}`);
    }
    return toolError(message);
  }
  try {
    await appendAudit(config.stateDir, { instance, tool, arguments: args, outcome: "success" });
  } catch (error) {
    return toolError(`The operation succeeded, but its audit entry could not be saved: ${errorMessage(error)}`);
  }
  return toolResult(`${tool} succeeded (instance "${instance}")`, result);
}

async function dataRoot(config: AppConfig): Promise<string> {
  if (!config.dataDir) throw new Error("PB_MCP_DATA_DIR is required for M5 backup file operations.");
  await mkdir(config.dataDir, { recursive: true });
  return realpath(config.dataDir);
}

async function allowedRead(config: AppConfig, path: string): Promise<{ root: string; resolved: string; contents: Buffer }> {
  const root = await dataRoot(config);
  const resolved = await realpath(isAbsolute(path) ? path : resolve(root, path));
  if (!isWithin(root, resolved)) throw new Error("Source path must resolve inside PB_MCP_DATA_DIR.");
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Source path is not a regular file.");
  return { root, resolved, contents: await readFile(resolved) };
}

async function allowedWrite(
  config: AppConfig,
  path: string,
  contents: Uint8Array,
  overwrite = false,
): Promise<string> {
  const root = await dataRoot(config);
  const resolved = await prepareWritePath(root, path, "Destination must resolve inside PB_MCP_DATA_DIR.");
  const flags = overwrite
    ? constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW
    : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const handle = await open(resolved, flags, 0o600);
  try {
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
  return await realpath(resolved);
}

function secretKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(secretKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      /(password|secret|token|smtp|s3|apikey|privatekey)/i.test(key)
        ? "[REDACTED]"
        : secretKeys(item),
    ]));
  }
  return value;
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
        const { name, client } = instanceClient(clients, instance);
        const settings = await client.read(() => client.pb.settings.getAll());
        return toolResult(`PocketBase settings (instance "${name}")`, secretKeys(settings));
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
        const { name, client } = instanceClient(clients, instance);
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
          const args = { settings };
          const preview = { sensitiveKeys };
          if (!confirm_token) {
            return toolResult("Sensitive settings change preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_settings_update",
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
            "pb_settings_update",
            args,
            preview,
          );
        } else if (confirm_token) {
          throw new Error("confirm_token is only accepted for sensitive settings changes.");
        }
        return audited(config, client, name, "pb_settings_update", { settings }, () =>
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
        const { name, client } = instanceClient(clients, instance);
        return audited(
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
        const { name, client } = instanceClient(clients, instance);
        return audited(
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
        const { name, client } = instanceClient(clients, instance);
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
        const { name, client } = instanceClient(clients, instance);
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
        const { name, client } = instanceClient(clients, instance);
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
        const { name, client } = instanceClient(clients, instance);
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
        return audited(config, client, name, "pb_logs_truncate", {}, () =>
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
        const { name, client } = instanceClient(clients, instance);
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
      description: "Run a registered PocketBase cron job immediately.",
      inputSchema: z.object({
        instance: instanceInput,
        jobId: z.string().min(1).max(255),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, jobId }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        return audited(config, client, name, "pb_cron_run", { jobId }, () =>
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
        const { name, client } = instanceClient(clients, instance);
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
        return audited(config, client, name, "pb_sql_query", {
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
        const { name, client } = instanceClient(clients, instance);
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
        const { name, client } = instanceClient(clients, instance);
        return audited(config, client, name, "pb_backup_create", { basename }, () =>
          client.pb.backups.create(basename));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_backup_download",
    {
      description: "Download a backup into PB_MCP_DATA_DIR using a temporary internal file token.",
      inputSchema: z.object({
        instance: instanceInput,
        key: z.string().min(1).max(255),
        destinationPath: z.string().min(1).max(4096),
        overwrite: z.boolean().default(false),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, key, destinationPath, overwrite }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        if (key.includes("/") || key.includes("\\") || key.includes("\0")) {
          throw new Error("Backup key must be a single safe filename.");
        }
        const token = await client.read(() => client.pb.files.getToken());
        const url = client.pb.backups.getDownloadURL(token, key);
        const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
        if (!response.ok) throw new Error(`PocketBase backup download returned HTTP ${response.status}.`);
        const contents = new Uint8Array(await response.arrayBuffer());
        const output = await allowedWrite(config, destinationPath, contents, overwrite);
        return toolResult(`Backup downloaded (instance "${name}")`, { key, path: output });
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
        const { name, client } = instanceClient(clients, instance);
        const source = await allowedRead(config, sourcePath);
        const filename = source.resolved.split(/[\\/]/).at(-1) ?? "backup.zip";
        const backups = await client.read(() => client.pb.backups.getFullList());
        const preview = {
          sourcePath: source.resolved,
          filename,
          size: source.contents.length,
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
        const bytes = source.contents.buffer.slice(
          source.contents.byteOffset,
          source.contents.byteOffset + source.contents.byteLength,
        ) as ArrayBuffer;
        const file = new File([bytes], filename, { type: "application/zip" });
        return audited(config, client, name, "pb_backup_upload", { sourcePath: source.resolved, filename }, () =>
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
        const { name, client } = instanceClient(clients, instance);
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
        const result = await audited(config, client, name, "pb_backup_restore", args, () =>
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
        const { name, client } = instanceClient(clients, instance);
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
        return audited(config, client, name, "pb_backup_delete", args, () =>
          client.pb.backups.delete(key));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
}
