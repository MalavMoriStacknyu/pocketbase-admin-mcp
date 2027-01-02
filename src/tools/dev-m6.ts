import { McpServer } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as z from "zod/v4";
import { EventSource } from "eventsource";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { requireConfirmation } from "../safety/confirmation.js";
import { stripHiddenRecordFields } from "../safety/field-exposure.js";
import { redactSecrets, toolOutputSchema, toolResult } from "../util/output.js";
import { isWithin, prepareWritePath, writeContents } from "../util/paths.js";
import { generateGoMigration } from "../util/go-migration.js";
import {
  generateGoTypes,
  generateTypeScriptTypes,
  GO_KEYWORDS,
  isGeneratedHeader,
  type SchemaCollection,
} from "../util/typegen.js";
import {
  destructiveAnnotations,
  errorMessage,
  instanceClient,
  instanceDataRoot,
  readAnnotations,
  toolError,
  writeAnnotations,
} from "./shared.js";

const instanceInput = z.string().min(1).max(63).optional();

async function dataRoot(config: AppConfig, instanceName: string): Promise<string> {
  return instanceDataRoot(
    config,
    instanceName,
    "PB_MCP_DATA_DIR (or instance dataDir) is required for M6 dev tools.",
  );
}

async function resolveInside(
  config: AppConfig,
  instanceName: string,
  path: string,
  allowReserved = false,
): Promise<string> {
  const root = await dataRoot(config, instanceName);
  return prepareWritePath(root, path, "Dev file paths must resolve inside PB_MCP_DATA_DIR.", {
    allowReserved,
  });
}

async function previewDevPath(
  config: AppConfig,
  instanceName: string,
  relativePath: string,
): Promise<string> {
  const root = await dataRoot(config, instanceName);
  const resolved = resolve(root, relativePath);
  let existing = dirname(resolved);
  while (true) {
    try {
      const real = await realpath(existing);
      if (!isWithin(root, real)) {
        throw new Error("Dev file paths must resolve inside PB_MCP_DATA_DIR.");
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      existing = dirname(existing);
    }
  }
  return resolved;
}

function sha256Hex(contents: string): string {
  return createHash("sha256").update(contents, "utf8").digest("hex");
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
  instanceName = "default",
): Promise<LocalDevFile[]> {
  const root = await dataRoot(config, instanceName);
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

async function writeDevFile(
  config: AppConfig,
  instance: string,
  tool: string,
  args: unknown,
  path: string,
  contents: string,
  overwrite: boolean,
  allowReserved = false,
) {
  const resolved = await resolveInside(config, instance, path, allowReserved);
  const exists = (await readIfExists(resolved)) !== undefined;
  if (exists && !overwrite) {
    throw new Error(`Refusing to overwrite existing file "${resolved}".`);
  }
  await writeContents(resolved, contents, exists);
  await appendAudit(config.stateDir, {
    instance,
    tool,
    arguments: args,
    outcome: "success",
  });
  return toolResult(`${tool} succeeded`, { path: resolved, created: !exists, overwritten: exists });
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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
      description: "List JS migration files inside the instance's PB_MCP_DATA_DIR/pb_migrations.",
      inputSchema: z.object({ instance: instanceInput }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance }) => {
      try {
        const { name } = instanceClient(clients, instance);
        const files = await listLocalDevFiles(config, "pb_migrations", name);
        return toolResult("Local PocketBase migration files", {
          instance: name,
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
      description: "List JS hook files inside the instance's PB_MCP_DATA_DIR/pb_hooks.",
      inputSchema: z.object({ instance: instanceInput }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance }) => {
      try {
        const { name } = instanceClient(clients, instance);
        const files = await listLocalDevFiles(config, "pb_hooks", name);
        return toolResult("Local PocketBase hook files", {
          instance: name,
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
      description:
        "Generate TypeScript (pocketbase-typegen style) or modern PocketBase Go types/proxies from live collections.",
      inputSchema: z.object({
        instance: instanceInput,
        language: z.enum(["typescript", "go"]).default("typescript"),
        packageName: z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/, "Go package name must be lowercase alphanumeric/underscore.")
          .refine((value) => !GO_KEYWORDS.has(value), "Go package name must not be a Go keyword.")
          .default("models"),
        goStyle: z.enum(["proxy", "struct", "both"]).default("proxy"),
        outputPath: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, language, packageName, goStyle, outputPath }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const collections = await client.read(() =>
          client.pb.collections.getFullList({ sort: "name" }));
        // SAFETY: SDK collection models have string `name` and plain JSON `fields`.
        const schema = collections as unknown as SchemaCollection[];
        const source = language === "go"
          ? generateGoTypes(schema, { packageName, style: goStyle })
          : generateTypeScriptTypes(schema);
        if (outputPath) {
          const existing = await readIfExists(await resolveInside(config, name, outputPath));
          const result = await writeDevFile(
            config,
            name,
            "pb_types_generate",
            { instance: name, language, ...(language === "go" ? { packageName, goStyle } : {}), outputPath },
            outputPath,
            source,
            // Only our own earlier output is replaced.
            isGeneratedHeader(existing),
          );
          return result;
        }
        return toolResult(`PocketBase ${language === "go" ? "Go" : "TypeScript"} types (instance "${name}")`, {
          filename: language === "go" ? "pocketbase_types.go" : "pocketbase-types.ts",
          language,
          source,
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_go_migration_generate",
    {
      description:
        "Generate a modern PocketBase Go (v0.43+) migration file (`m.Register`) from live collection schemas, preserving IDs, fields, rules, and indexes.",
      inputSchema: z.object({
        instance: instanceInput,
        collection: z.string().min(1).max(255).optional(),
        packageName: z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/, "Go package name must be lowercase alphanumeric/underscore.")
          .refine((value) => !GO_KEYWORDS.has(value), "Go package name must not be a Go keyword.")
          .default("migrations"),
        outputPath: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, packageName, outputPath }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        let collections: SchemaCollection[];
        if (collection) {
          const single = await client.read(() => client.pb.collections.getOne(collection));
          // SAFETY: SDK collection model matches SchemaCollection JSON shape.
          collections = [single as unknown as SchemaCollection];
        } else {
          const all = await client.read(() => client.pb.collections.getFullList({ sort: "name" }));
          collections = (all as unknown as SchemaCollection[]).filter(
            (item) => item.system !== true && !item.name.startsWith("_"),
          );
        }

        const redactedCollections = redactSecrets(collections) as SchemaCollection[];
        const source = generateGoMigration(redactedCollections, {
          packageName,
          singleCollection: Boolean(collection),
        });

        if (outputPath) {
          const existing = await readIfExists(await resolveInside(config, name, outputPath));
          return await writeDevFile(
            config,
            name,
            "pb_go_migration_generate",
            { instance: name, collection: collection ?? null, packageName, outputPath },
            outputPath,
            source,
            isGeneratedHeader(existing),
          );
        }

        const timestamp = Math.floor(Date.now() / 1000);
        const suffix = collection ? collection.replace(/[^A-Za-z0-9_-]+/g, "_") : "collections";
        return toolResult(`PocketBase Go migration (instance "${name}")`, {
          filename: `${timestamp}_${suffix}.go`,
          packageName,
          collectionCount: collections.length,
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
      description: "Create a JS PocketBase migration file in PB_MCP_DATA_DIR/pb_migrations. Requires admin mode and confirmation.",
      inputSchema: z.object({
        instance: instanceInput,
        name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
        up: z.string().min(1).max(100_000),
        down: z.string().max(100_000).default("// rollback: add implementation"),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, name, up, down, confirm_token }) => {
      try {
        const { name: instanceName, client } = instanceClient(clients, instance);
        if (client.config.mode !== "admin") {
          throw new Error(`This tool requires admin mode for instance "${instanceName}".`);
        }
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
        const previewPath = await previewDevPath(config, instanceName, `pb_migrations/<timestamp>_${name}.js`);
        const pending = await requireConfirmation({
          stateDir: config.stateDir,
          secret: config.confirmationSecret,
          token: confirm_token,
          instance: instanceName,
          action: "pb_migration_create",
          args: { name, up, down },
          preview: { path: previewPath, sourceHash: sha256Hex(source) },
          message: "Migration file creation preview; call again with confirm_token.",
        });
        if (pending) return pending;

        const timestamp = Math.floor(Date.now() / 1000);
        const path = `pb_migrations/${timestamp}_${name}.js`;
        return await writeDevFile(
          config,
          instanceName,
          "pb_migration_create",
          { name, up, down },
          path,
          source,
          false,
          true,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  if (canAdmin) server.registerTool(
    "pb_hook_scaffold",
    {
      description: "Create a pb_hooks JavaScript scaffold for an event, route, or cron. Requires admin mode and confirmation.",
      inputSchema: z.object({
        instance: instanceInput,
        kind: z.enum(["event", "route", "cron"]),
        name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
        confirm_token: z.string().min(1).max(4096).optional(),
        confirm_overwrite: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, kind, name, confirm_token, confirm_overwrite }) => {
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
        const previewPath = await previewDevPath(config, instanceName, path);
        const exists = (await readIfExists(previewPath)) !== undefined;
        const pending = await requireConfirmation({
          stateDir: config.stateDir,
          secret: config.confirmationSecret,
          token: confirm_token ?? confirm_overwrite,
          instance: instanceName,
          action: "pb_hook_scaffold",
          args: { kind, name },
          preview: { path: previewPath, overwrite: exists, sourceHash: sha256Hex(source) },
          message: exists
            ? "Hook file already exists; overwrite confirmation required."
            : "Hook scaffold creation preview; call again with confirm_token.",
        });
        if (pending) return pending;

        return await writeDevFile(
          config,
          instanceName,
          "pb_hook_scaffold",
          { kind, name },
          path,
          source,
          exists,
          true,
        );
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
        const resolved = await client.read(() => client.pb.collections.getOne(collection));
        if (resolved.system === true || resolved.name === "_superusers" || resolved.name.startsWith("_")) {
          throw new Error("Realtime watches cannot target system collections.");
        }
        const events: unknown[] = [];
        let resolveWatch: (() => void) | undefined;
        const completed = new Promise<void>((resolve) => {
          resolveWatch = resolve;
        });
        const topic = recordId ?? "*";
        unsubscribe = await client.pb.collection(resolved.name).subscribe(topic, (event) => {
          events.push(event);
          if (events.length >= maxEvents) resolveWatch?.();
        });
        const timeout = setTimeout(() => resolveWatch?.(), durationSeconds * 1000);
        await completed;
        clearTimeout(timeout);
        await unsubscribe();
        unsubscribe = undefined;
        const sanitizedEvents = await Promise.all(
          events.map(async (event) => {
            if (event && typeof event === "object" && "record" in event) {
              const entry = event as { record: unknown };
              return {
                ...entry,
                record: await stripHiddenRecordFields(client, resolved.name, entry.record),
              };
            }
            return event;
          }),
        );
        return toolResult(`Realtime watch completed (instance "${name}")`, {
          collection,
          topic,
          durationSeconds,
          eventCount: sanitizedEvents.length,
          maxEvents,
          events: sanitizedEvents,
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
      description: "Generate a JavaScript SDK or modern PocketBase Go (core.App) snippet for a collection operation.",
      inputSchema: z.object({
        instance: instanceInput,
        collection: z.string().min(1).max(255),
        operation: z.enum(["list", "get", "create", "update", "delete"]),
        target: z.enum(["js", "go"]).default("js"),
        filter: z.string().max(20_000).optional(),
        fields: z.string().max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, collection, operation, target, filter, fields }) => {
      try {
        const { client } = instanceClient(clients, instance);
        if (target === "go") {
          const lines: string[] = [];
          const colLit = JSON.stringify(collection);
          if (operation === "list") {
            const filterLit = JSON.stringify(filter ?? "");
            lines.push(
              filter
                ? `records, err := app.FindRecordsByFilter(${colLit}, ${filterLit}, "-created", 30, 0, dbx.Params{/* placeholder values */})`
                : `records, err := app.FindRecordsByFilter(${colLit}, "", "-created", 30, 0)`,
            );
          } else if (operation === "get") {
            lines.push(`record, err := app.FindRecordById(${colLit}, "RECORD_ID")`);
          } else if (operation === "create") {
            lines.push(
              `collection, err := app.FindCollectionByNameOrId(${colLit})`,
              `if err != nil {`,
              `\treturn err`,
              `}`,
              `record := core.NewRecord(collection)`,
              `// record.Set("field", value)`,
              `err = app.Save(record)`,
            );
          } else if (operation === "update") {
            lines.push(
              `record, err := app.FindRecordById(${colLit}, "RECORD_ID")`,
              `if err != nil {`,
              `\treturn err`,
              `}`,
              `// record.Set("field", value)`,
              `err = app.Save(record)`,
            );
          } else {
            lines.push(
              `record, err := app.FindRecordById(${colLit}, "RECORD_ID")`,
              `if err != nil {`,
              `\treturn err`,
              `}`,
              `err = app.Delete(record)`,
            );
          }
          return toolResult(`PocketBase Go ${operation} snippet`, {
            language: "go",
            source: lines.join("\n"),
          });
        }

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
        { title: "Settings", url: "https://pocketbase.io/docs/api-settings/", keywords: "settings smtp s3 batch apple" },
        { title: "SQL API", url: "https://pocketbase.io/docs/api-sql/", keywords: "sql raw query superuser" },
        { title: "Backups", url: "https://pocketbase.io/docs/go-overview/", keywords: "backup restore download" },
        { title: "Go overview", url: "https://pocketbase.io/docs/go-overview/", keywords: "go golang extend framework app core" },
        { title: "Go routing", url: "https://pocketbase.io/docs/go-routing/", keywords: "go golang route router onserve custom endpoint middleware" },
        { title: "Go event hooks", url: "https://pocketbase.io/docs/go-event-hooks/", keywords: "go golang hooks onrecord events trigger" },
        { title: "Go migrations", url: "https://pocketbase.io/docs/go-migrations/", keywords: "go golang migrations register schema up down" },
        { title: "Go records", url: "https://pocketbase.io/docs/go-records/", keywords: "go golang records find save proxy core.record" },
        { title: "Go database", url: "https://pocketbase.io/docs/go-database/", keywords: "go golang db dbx sql query builder" },
        { title: "Go jobs scheduling", url: "https://pocketbase.io/docs/go-jobs-scheduling/", keywords: "go golang cron jobs schedule" },
        { title: "Go collections", url: "https://pocketbase.io/docs/go-collections/", keywords: "go golang collections schema fields newbasecollection" },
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
