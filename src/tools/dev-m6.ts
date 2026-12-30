import { McpServer } from "@modelcontextprotocol/server";
import { constants } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import { EventSource } from "eventsource";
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
const destructiveAnnotations = { ...writeAnnotations, destructiveHint: true } as const;

const instanceInput = z.string().min(1).max(63).optional();

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function instanceClient(clients: Map<string, PocketBaseClient>, instance?: string) {
  const name = instance ?? "default";
  const client = clients.get(name);
  if (!client) {
    throw new Error(
      `Unknown PocketBase instance "${name}". Configured instances: ${[...clients.keys()].join(", ")}.`,
    );
  }
  return { name, client };
}

function dataRoot(config: AppConfig): string {
  if (!config.dataDir) throw new Error("PB_MCP_DATA_DIR is required for M6 dev tools.");
  return config.dataDir;
}

async function resolveInside(config: AppConfig, path: string): Promise<string> {
  const root = await realpath(dataRoot(config));
  return prepareWritePath(root, path, "Dev file paths must resolve inside PB_MCP_DATA_DIR.");
}

export interface LocalDevFile {
  name: string;
  path: string;
  size: number;
  modifiedAt: string;
}

export async function listLocalDevFiles(
  config: AppConfig,
  directory: "pb_migrations" | "pb_hooks",
): Promise<LocalDevFile[]> {
  const root = await realpath(dataRoot(config));
  const directoryPath = join(root, directory);
  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const files: LocalDevFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const resolved = await realpath(join(directoryPath, entry.name));
    if (!isWithin(root, resolved)) {
      throw new Error(`Dev file "${resolved}" resolves outside PB_MCP_DATA_DIR.`);
    }
    const info = await stat(resolved);
    files.push({
      name: entry.name,
      path: resolved,
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
    });
  }
  return files.sort((left, right) => left.name.localeCompare(right.name));
}

function tsType(field: Record<string, unknown>): string {
  switch (field.type) {
    case "number": return "number";
    case "bool": return "boolean";
    case "json": return "unknown";
    case "date":
    case "autodate":
    case "text":
    case "email":
    case "url":
    case "editor":
      return "string";
    case "relation":
    case "file":
    case "select":
      // PocketBase treats maxSelect 0 and 1 as single-value.
      return Number(field.maxSelect) > 1 ? "string[]" : "string";
    default:
      return "unknown";
  }
}

function safeIdentifier(name: string): string {
  const value = name.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(value) ? value : `_${value}`;
}

async function writeDevFile(
  config: AppConfig,
  instance: string,
  tool: string,
  args: unknown,
  path: string,
  contents: string,
  overwrite: boolean,
  confirmToken?: string,
) {
  const resolved = await resolveInside(config, path);
  let exists = true;
  try {
    await readFile(resolved);
  } catch {
    exists = false;
  }
  if (exists && !overwrite) {
    throw new Error(`Refusing to overwrite existing file "${resolved}" without confirmation.`);
  }
  const preview = { path: resolved, overwrite: exists };
  if (exists && confirmToken) {
    await consumeConfirmation(
      config.stateDir,
      config.confirmationSecret,
      confirmToken,
      instance,
      tool,
      args,
      preview,
    );
  }
  const flags = exists
    ? constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW
    : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const handle = await open(resolved, flags, 0o600);
  try {
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
  await appendAudit(config.stateDir, {
    instance,
    tool,
    arguments: args,
    outcome: "success",
  });
  return toolResult(`${tool} succeeded`, { path: resolved, created: !exists, overwritten: exists });
}

export function registerDevTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (!config.toolsets.includes("dev")) return;
  Reflect.set(globalThis, "EventSource", EventSource);

  server.registerTool(
    "pb_migrations_list",
    {
      description: "List JS migration files inside PB_MCP_DATA_DIR/pb_migrations.",
      inputSchema: z.object({}),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async () => {
      try {
        const files = await listLocalDevFiles(config, "pb_migrations");
        return toolResult("Local PocketBase migration files", {
          directory: "pb_migrations",
          count: files.length,
          files,
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_hooks_list",
    {
      description: "List JS hook files inside PB_MCP_DATA_DIR/pb_hooks.",
      inputSchema: z.object({}),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async () => {
      try {
        const files = await listLocalDevFiles(config, "pb_hooks");
        return toolResult("Local PocketBase hook files", {
          directory: "pb_hooks",
          count: files.length,
          files,
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_types_generate",
    {
      description: "Generate a TypeScript interface file from live PocketBase collections.",
      inputSchema: z.object({
        instance: instanceInput,
        outputPath: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, outputPath }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const collections = await client.read(() =>
          client.pb.collections.getFullList({ sort: "name" }));
        const lines = [
          "// Generated by pocketbase-mcp; do not edit manually.",
          "",
        ];
        for (const collection of collections) {
          const interfaceName = safeIdentifier(collection.name)
            .replace(/(^|_)([a-z])/gi, (_, _separator, letter: string) => letter.toUpperCase())
            .replace(/_/g, "");
          lines.push(`export interface ${interfaceName} {`);
          lines.push("  id: string;");
          for (const field of collection.fields) {
            if (typeof field.name !== "string" || field.name === "id") continue;
            const optional = field.required === true ? "" : "?";
            lines.push(`  ${JSON.stringify(field.name)}${optional}: ${tsType(field)};`);
          }
          lines.push("}");
          lines.push("");
        }
        const source = lines.join("\n");
        if (outputPath) {
          const result = await writeDevFile(
            config,
            name,
            "pb_types_generate",
            { instance: name, outputPath },
            outputPath,
            source,
            false,
          );
          return result;
        }
        return toolResult(`PocketBase TypeScript types (instance "${name}")`, {
          filename: "pocketbase-types.ts",
          source,
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  // Migrations and hooks are code PocketBase executes, so they need admin mode.
  const canAdmin = Object.values(config.instances).some((instance) => instance.mode === "admin");
  if (canAdmin) server.registerTool(
    "pb_migration_create",
    {
      description: "Create a JS PocketBase migration file in PB_MCP_DATA_DIR/pb_migrations.",
      inputSchema: z.object({
        instance: instanceInput,
        name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
        up: z.string().min(1).max(100_000),
        down: z.string().max(100_000).default("// rollback: add implementation"),
        confirm_overwrite: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, name, up, down, confirm_overwrite }) => {
      try {
        const { name: instanceName, client } = instanceClient(clients, instance);
        if (client.config.mode !== "admin") {
          throw new Error(`This tool requires admin mode for instance "${instanceName}".`);
        }
        const timestamp = Math.floor(Date.now() / 1000);
        const path = `pb_migrations/${timestamp}_${name}.js`;
        const source = [
          `/// <reference path="../pb_data/types.d.ts" />`,
          "",
          `migrate((app) => {`,
          up,
          `}, (app) => {`,
          down,
          `});`,
          "",
        ].join("\n");
        const preview = { path, upLength: up.length, downLength: down.length };
        const args = { name, up, down };
        const resolved = await resolveInside(config, path);
        let exists = true;
        try {
          await readFile(resolved);
        } catch {
          exists = false;
        }
        if (exists && !confirm_overwrite) {
          const previewToken = createConfirmation(
            config.confirmationSecret,
            instanceName,
            "pb_migration_create",
            args,
            preview,
          );
          return toolResult("Migration file already exists; overwrite confirmation required.", {
            action: "preview",
            ...preview,
            confirm_token: previewToken,
          });
        }
        if (exists) {
          if (!confirm_overwrite) {
            throw new Error("Existing migration file requires confirm_overwrite.");
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_overwrite,
            instanceName,
            "pb_migration_create",
            args,
            preview,
          );
        }
        await writeDevFile(
          config,
          instanceName,
          "pb_migration_create",
          args,
          path,
          source,
          exists,
          undefined,
        );
        return toolResult("Migration file created", { path: resolved });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  if (canAdmin) server.registerTool(
    "pb_hook_scaffold",
    {
      description: "Create a pb_hooks JavaScript scaffold for an event, route, or cron.",
      inputSchema: z.object({
        instance: instanceInput,
        kind: z.enum(["event", "route", "cron"]),
        name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
        confirm_overwrite: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, kind, name, confirm_overwrite }) => {
      try {
        const { name: instanceName, client } = instanceClient(clients, instance);
        if (client.config.mode !== "admin") {
          throw new Error(`This tool requires admin mode for instance "${instanceName}".`);
        }
        const path = `pb_hooks/${name}.pb.js`;
        let source: string;
        if (kind === "event") {
          source = [
            `onRecordAfterCreateSuccess((e) => {`,
            `  console.log("record created:", e.record?.id);`,
            `  e.next();`,
            `});`,
            "",
          ].join("\n");
        } else if (kind === "route") {
          source = [
            `routerAdd("GET", "/api/mcp/${name}", (e) => {`,
            `  return e.json(200, { ok: true });`,
            `});`,
            "",
          ].join("\n");
        } else {
          source = [
            `cronAdd("${name}", "* * * * *", () => {`,
            `  console.log("cron ${name} ran");`,
            `});`,
            "",
          ].join("\n");
        }
        const args = { kind, name };
        const resolved = await resolveInside(config, path);
        let exists = true;
        try {
          await readFile(resolved);
        } catch {
          exists = false;
        }
        if (exists && !confirm_overwrite) {
          const preview = { path: resolved, overwrite: true };
          return toolResult("Hook file already exists; overwrite confirmation required.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              instanceName,
              "pb_hook_scaffold",
              args,
              preview,
            ),
          });
        }
        if (exists) {
          if (!confirm_overwrite) {
            throw new Error("Existing hook file requires confirm_overwrite.");
          }
          const preview = { path: resolved, overwrite: true };
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_overwrite,
            instanceName,
            "pb_hook_scaffold",
            args,
            preview,
          );
        }
        await writeDevFile(
          config,
          instanceName,
          "pb_hook_scaffold",
          args,
          path,
          source,
          exists,
          undefined,
        );
        return toolResult("Hook scaffold created", { path: resolved });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_realtime_watch",
    {
      description: "Watch one PocketBase collection or record for up to 60 seconds, then unsubscribe automatically.",
      inputSchema: z.object({
        instance: instanceInput,
        collection: z.string().min(1).max(255),
        recordId: z.string().min(1).max(255).optional(),
        durationSeconds: z.number().int().min(1).max(60).default(5),
        maxEvents: z.number().int().min(1).max(200).default(50),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, collection, recordId, durationSeconds, maxEvents }) => {
      let unsubscribe: (() => Promise<void>) | undefined;
      try {
        const { name, client } = instanceClient(clients, instance);
        if (collection === "_superusers" || collection.startsWith("_")) {
          throw new Error("Realtime watches cannot target system collections.");
        }
        await client.read(() => client.pb.collections.getOne(collection));
        const events: unknown[] = [];
        let resolveWatch: (() => void) | undefined;
        const completed = new Promise<void>((resolve) => {
          resolveWatch = resolve;
        });
        const topic = recordId ?? "*";
        unsubscribe = await client.pb.collection(collection).subscribe(topic, (event) => {
          events.push(event);
          if (events.length >= maxEvents) resolveWatch?.();
        });
        const timeout = setTimeout(() => resolveWatch?.(), durationSeconds * 1000);
        await completed;
        clearTimeout(timeout);
        await unsubscribe();
        unsubscribe = undefined;
        return toolResult(`Realtime watch completed (instance "${name}")`, {
          collection,
          topic,
          durationSeconds,
          eventCount: events.length,
          maxEvents,
          events,
        });
      } catch (error) {
        if (unsubscribe) await unsubscribe().catch(() => undefined);
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_client_snippet",
    {
      description: "Generate a JavaScript PocketBase SDK snippet for a collection query.",
      inputSchema: z.object({
        instance: instanceInput,
        collection: z.string().min(1).max(255),
        operation: z.enum(["list", "get", "create", "update", "delete"]),
        filter: z.string().max(20_000).optional(),
        fields: z.string().max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, collection, operation, filter, fields }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const lines = [
          `import PocketBase from "pocketbase";`,
          ``,
          `const pb = new PocketBase(${JSON.stringify(client.config.url)});`,
          `const records = pb.collection(${JSON.stringify(collection)});`,
          ``,
        ];
        if (operation === "list") {
          if (filter) lines.splice(3, 0, `const params = { /* values for filter placeholders */ };`);
          lines.push(`await records.getList(1, 30, {`);
          if (filter) lines.push(`  filter: pb.filter(${JSON.stringify(filter)}, params),`);
          if (fields) lines.push(`  fields: ${JSON.stringify(fields)},`);
          lines.push(`});`);
        } else if (operation === "get") {
          lines.push(`await records.getOne("RECORD_ID");`);
        } else if (operation === "create") {
          lines.push(`await records.create({ /* fields */ });`);
        } else if (operation === "update") {
          lines.push(`await records.update("RECORD_ID", { /* fields */ });`);
        } else {
          lines.push(`await records.delete("RECORD_ID");`);
        }
        return toolResult(`PocketBase ${operation} snippet`, { language: "javascript", source: lines.join("\n") });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_docs_search",
    {
      description: "Search the bundled version-stamped PocketBase MCP notes and official documentation links.",
      inputSchema: z.object({
        query: z.string().min(1).max(200),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ query }) => {
      const needle = query.toLowerCase();
      const index = [
        { title: "Records API", url: "https://pocketbase.io/docs/api-records/", keywords: "records create update delete batch filter" },
        { title: "Collections API", url: "https://pocketbase.io/docs/api-collections/", keywords: "schema collections fields indexes import" },
        { title: "Rules and filters", url: "https://pocketbase.io/docs/api-rules-and-filters/", keywords: "rules filters auth permissions" },
        { title: "Authentication", url: "https://pocketbase.io/docs/authentication/", keywords: "auth users impersonate oauth password" },
        { title: "Files", url: "https://pocketbase.io/docs/files/", keywords: "files upload download protected token" },
        { title: "Settings", url: "https://pocketbase.io/docs/api-settings/", keywords: "settings smtp s3 batch" },
        { title: "SQL API", url: "https://pocketbase.io/docs/api-sql/", keywords: "sql raw query superuser" },
        { title: "Backups", url: "https://pocketbase.io/docs/go-overview/", keywords: "backup restore download" },
      ];
      const matches = index.filter((entry) =>
        `${entry.title} ${entry.keywords} ${entry.url}`.toLowerCase().includes(needle));
      return toolResult("Bundled PocketBase documentation index", {
        version: "PocketBase 0.43.3+",
        matches,
      });
    },
  );
}
