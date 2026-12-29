import { McpServer } from "@modelcontextprotocol/server";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { consumeConfirmation, createConfirmation } from "../safety/confirmation.js";
import { toolOutputSchema, toolResult } from "../util/output.js";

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

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

async function resolveInside(config: AppConfig, path: string): Promise<string> {
  const root = await realpath(dataRoot(config));
  const resolved = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const parent = dirname(resolved);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  if (!isWithin(root, realParent)) {
    throw new Error("Dev file paths must resolve inside PB_MCP_DATA_DIR.");
  }
  return resolved;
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
      return field.maxSelect === 1 ? "string" : "string[]";
    case "file":
      return field.maxSelect === 1 ? "string" : "string[]";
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

  server.registerTool(
    "pb_types_generate",
    {
      description: "Generate a TypeScript interface file from live PocketBase collections.",
      inputSchema: z.object({
        instance: instanceInput,
        outputPath: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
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
          for (const field of collection.fields as unknown as Array<Record<string, unknown>>) {
            if (
              typeof field.name !== "string" ||
              field.name === "id" ||
              field.name === "created" ||
              field.name === "updated"
            ) continue;
            const optional = field.required === true ? "" : "?";
            lines.push(`  ${JSON.stringify(field.name)}${optional}: ${tsType(field)};`);
          }
          if (collection.type === "base" || collection.type === "auth") {
            lines.push("  created: string;");
            lines.push("  updated: string;");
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

  server.registerTool(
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
        const { name: instanceName } = instanceClient(clients, instance);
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

  server.registerTool(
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
        const { name: instanceName } = instanceClient(clients, instance);
        const path = `pb_hooks/${name}.pb.js`;
        let source: string;
        if (kind === "event") {
          source = [
            `onRecordAfterCreateSuccess((e) => {`,
            `  console.log("record created:", e.Record?.Id);`,
            `  e.Next();`,
            `}, "*");`,
            "",
          ].join("\n");
        } else if (kind === "route") {
          source = [
            `routerAdd("GET", "/api/mcp/${name}", (e) => {`,
            `  return e.JSON(200, { ok: true });`,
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
