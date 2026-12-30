import { McpServer } from "@modelcontextprotocol/server";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { appendAudit } from "../safety/audit.js";
import { consumeConfirmation, createConfirmation } from "../safety/confirmation.js";
import { PocketBaseClient } from "../pb/client.js";
import { redactSecrets, toolOutputSchema, toolResult } from "../util/output.js";
import { isWithin, prepareWritePath } from "../util/paths.js";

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

const collectionInput = z.string().min(1).max(255);
const recordDataInput = z.record(z.string(), z.unknown());
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), collection: collectionInput, data: recordDataInput }),
  z.object({ action: z.literal("update"), collection: collectionInput, id: z.string().min(1).max(255), data: recordDataInput }),
  z.object({ action: z.literal("upsert"), collection: collectionInput, data: recordDataInput }),
  z.object({ action: z.literal("delete"), collection: collectionInput, id: z.string().min(1).max(255) }),
]);

interface DeleteRoot {
  collection: string;
  id: string;
}

interface DeletePreview {
  affectedRecords: number;
  recordsByCollection: Record<string, number>;
  affectedFileReferences: number;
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

async function writableCollection(client: PocketBaseClient, collectionName: string) {
  if (client.config.mode === "readonly") {
    throw new Error(`Instance "${client.config.url}" is readonly; set its mode to write or admin.`);
  }
  const collection = await client.read(() => client.pb.collections.getOne(collectionName));
  if (collection.name.startsWith("_") && client.config.mode !== "admin") {
    throw new Error(`Writes to system collection "${collection.name}" require admin mode.`);
  }
  return collection;
}

async function auditedWrite(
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
      await appendAudit(config.stateDir, {
        instance,
        tool,
        arguments: args,
        outcome: "failure",
      });
    } catch (auditError) {
      return toolError(`${message} Audit logging also failed: ${errorMessage(auditError)}`);
    }
    return toolError(message);
  }

  try {
    await appendAudit(config.stateDir, {
      instance,
      tool,
      arguments: args,
      outcome: "success",
    });
  } catch (error) {
    return toolError(
      `The PocketBase write succeeded, but its audit entry could not be saved: ${errorMessage(error)}`,
    );
  }
  return toolResult(`${tool} succeeded (instance "${instance}")`, result);
}

async function deletePreview(
  client: PocketBaseClient,
  roots: DeleteRoot[],
): Promise<DeletePreview> {
  const collections = await client.pb.collections.getFullList();
  const byName = new Map(collections.map((collection) => [collection.name, collection]));
  const allRecords = new Map<string, { collection: string; record: Record<string, unknown> }>();
  const pending = [...roots];
  const maxAffectedRecords = 10_000;

  while (pending.length > 0) {
    const root = pending.pop()!;
    const collection = byName.get(root.collection) ??
      collections.find((candidate) => candidate.id === root.collection);
    if (!collection) {
      throw new Error(`Collection "${root.collection}" was not found while previewing deletes.`);
    }
    const key = `${collection.id}:${root.id}`;
    if (allRecords.has(key)) continue;

    const record = await client.pb.collection(collection.name).getOne(root.id);
    allRecords.set(key, { collection: collection.name, record });
    if (allRecords.size > maxAffectedRecords) {
      throw new Error(
        `Delete preview exceeds ${maxAffectedRecords} affected records; refusing an incomplete cascade preview.`,
      );
    }

    const relationFields = collections.flatMap((candidate) =>
      candidate.fields
        .filter((field) =>
          field.type === "relation" &&
          field.cascadeDelete === true &&
          field.collectionId === collection.id
        )
        .map((field) => ({ collection: candidate, field }))
    );

    for (const { collection: childCollection, field } of relationFields) {
      if (childCollection.name.startsWith("_") && client.config.mode !== "admin") {
        throw new Error(
          `Delete may cascade into system collection "${childCollection.name}", which requires admin mode.`,
        );
      }
      const filter = client.pb.filter(`${field.name} ?= {:id}`, { id: root.id });
      const firstPage = await client.pb.collection(childCollection.name).getList(1, 200, {
        filter,
        fields: "id",
      });
      if (firstPage.totalItems > maxAffectedRecords) {
        throw new Error(
          `Delete preview exceeds ${maxAffectedRecords} affected records; refusing an incomplete cascade preview.`,
        );
      }
      for (const child of firstPage.items) {
        pending.push({ collection: childCollection.name, id: child.id });
      }
      for (
        let page = 2;
        page <= firstPage.totalPages;
        page += 1
      ) {
        const result = await client.pb.collection(childCollection.name).getList(page, 200, {
          filter,
          fields: "id",
        });
        for (const child of result.items) {
          pending.push({ collection: childCollection.name, id: child.id });
        }
      }
    }
  }

  const recordsByCollection: Record<string, number> = {};
  let affectedFileReferences = 0;
  for (const { collection, record } of allRecords.values()) {
    recordsByCollection[collection] = (recordsByCollection[collection] ?? 0) + 1;
    const schema = byName.get(collection);
    for (const field of schema?.fields.filter((item) => item.type === "file") ?? []) {
      const value = record[field.name];
      if (typeof value === "string" && value.length > 0) affectedFileReferences += 1;
      else if (Array.isArray(value)) {
        affectedFileReferences += value.filter((item) => typeof item === "string" && item.length > 0).length;
      }
    }
  }
  return {
    affectedRecords: allRecords.size,
    recordsByCollection,
    affectedFileReferences,
  };
}

async function matchingRecordIds(
  client: PocketBaseClient,
  collection: string,
  filter: string,
): Promise<string[]> {
  const ids: string[] = [];
  const maxAffectedRecords = 10_000;
  const firstPage = await client.pb.collection(collection).getList(1, 200, {
    filter,
    fields: "id",
  });
  if (firstPage.totalItems > maxAffectedRecords) {
    throw new Error(
      `Bulk operation exceeds ${maxAffectedRecords} matching records; narrow the filter.`,
    );
  }
  ids.push(...firstPage.items.map((record) => record.id));
  for (let page = 2; page <= firstPage.totalPages; page += 1) {
    const result = await client.pb.collection(collection).getList(page, 200, {
      filter,
      fields: "id",
    });
    ids.push(...result.items.map((record) => record.id));
  }
  return ids;
}

async function requireEnabledBatch(
  client: PocketBaseClient,
  requestCount: number,
): Promise<number> {
  const settings = await client.read(() => client.pb.settings.getAll());
  const batchSettings = settings.batch as { enabled?: unknown; maxRequests?: unknown } | undefined;
  if (batchSettings?.enabled !== true) {
    throw new Error(
      "PocketBase batch API is disabled. Enable batch.enabled in PocketBase settings; no non-atomic fallback was attempted.",
    );
  }
  const maxRequests = typeof batchSettings.maxRequests === "number"
    ? batchSettings.maxRequests
    : 0;
  if (maxRequests > 0 && requestCount > maxRequests) {
    throw new Error(
      `Bulk operation has ${requestCount} updates/deletes, exceeding PocketBase batch.maxRequests (${maxRequests}); narrow the filter.`,
    );
  }
  return maxRequests;
}

export function generateSeedValue(
  field: Record<string, unknown>,
  index: number,
): unknown {
  const suffix = `${index}-${randomBytes(4).toString("hex")}`;
  switch (field.type) {
    case "text":
    case "editor":
      return `seed ${suffix}`;
    case "email":
      return `seed-${suffix}@example.invalid`;
    case "url":
      return `https://example.invalid/${suffix}`;
    case "number":
      return index + 1;
    case "bool":
      return index % 2 === 0;
    case "json":
      return { seed: suffix };
    case "date":
      return new Date(Date.now() + index * 60_000).toISOString();
    case "select": {
      const values = field.values;
      return Array.isArray(values) && values.length > 0
        ? (Number(field.maxSelect) > 1
            ? [values[index % values.length]]
            : values[index % values.length])
        : undefined;
    }
    default:
      return undefined;
  }
}

export function parseCsvRows(source: string): Record<string, unknown>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "\"") {
      if (quoted && source[index + 1] === "\"") {
        field += "\"";
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "," && !quoted) {
      row.push(field);
      field = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("Invalid CSV: unterminated quoted field.");
  row.push(field);
  if (row.some((value) => value.length > 0)) rows.push(row);
  if (rows.length < 2) throw new Error("CSV import requires a header row and at least one record.");

  const headers = rows[0].map((value) => value.trim());
  if (headers.some((value) => value.length === 0) ||
      new Set(headers).size !== headers.length) {
    throw new Error("CSV headers must be non-empty and unique.");
  }

  return rows.slice(1).map((values) => {
    const result: Record<string, unknown> = {};
    headers.forEach((header, index) => {
      const value = values[index] ?? "";
      if (value === "") {
        result[header] = "";
      } else if (/^(true|false|null|-?\d+(?:\.\d+)?|\{.*\}|\[.*\])$/i.test(value)) {
        try {
          result[header] = JSON.parse(value);
        } catch {
          result[header] = value;
        }
      } else {
        result[header] = value;
      }
    });
    return result;
  });
}

function csvValue(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (value === null || value === undefined) text = "";
  else text = JSON.stringify(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll("\"", "\"\"")}"` : text;
}

export function serializeCsvRows(records: Record<string, unknown>[]): string {
  if (records.length === 0) return "";
  const headers = [...new Set(records.flatMap((record) => Object.keys(record)))];
  return [
    headers.map(csvValue).join(","),
    ...records.map((record) =>
      headers.map((header) => csvValue(record[header])).join(",")),
  ].join("\r\n");
}

async function dataRoot(config: AppConfig): Promise<string> {
  if (!config.dataDir) throw new Error("PB_MCP_DATA_DIR is required for record import/export.");
  return realpath(config.dataDir);
}

export const recordFileMaxBytes = 10 * 1024 * 1024;

export function assertRecordFileSize(size: number, operation: "Import" | "Export"): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${operation} file size is invalid.`);
  }
  if (size > recordFileMaxBytes) {
    throw new Error(`${operation} file exceeds the 10 MB limit.`);
  }
}

async function readImportFile(config: AppConfig, path: string): Promise<{ resolved: string; source: string }> {
  const root = await dataRoot(config);
  const resolved = await realpath(isAbsolute(path) ? path : resolve(root, path));
  if (!isWithin(root, resolved)) {
    throw new Error("Import path must resolve inside PB_MCP_DATA_DIR.");
  }
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Import path must be a regular file.");
  assertRecordFileSize(info.size, "Import");
  return { resolved, source: await readFile(resolved, "utf8") };
}

export function registerRecordWriteTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (!config.toolsets.includes("records")) return;

  const commonInput = { instance: z.string().min(1).max(63).optional() };

  server.registerTool(
    "pb_records_export",
    {
      description: "Export up to 10,000 matching records to a JSON or CSV file inside PB_MCP_DATA_DIR.",
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        format: z.enum(["json", "csv"]).default("json"),
        outputPath: z.string().min(1).max(4096),
        filter: z.string().min(1).max(20_000).optional(),
        filterParams: z.record(z.string(), z.unknown()).optional(),
        sort: z.string().max(2048).optional(),
        expand: z.string().max(4096).optional(),
        fields: z.string().max(4096).optional(),
      }).refine(
        ({ filter, filterParams }) => filterParams === undefined || filter !== undefined,
        { message: "filterParams require a filter expression.", path: ["filterParams"] },
      ),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, format, outputPath, filter, filterParams, sort, expand, fields }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await client.read(() =>
          client.pb.collections.getOne(collection));
        const compiledFilter = filter
          ? client.pb.filter(filter, filterParams)
          : undefined;
        const records: Record<string, unknown>[] = [];
        const firstPage = await client.pb.collection(resolved.name).getList(1, 200, {
          ...(compiledFilter ? { filter: compiledFilter } : {}),
          ...(sort ? { sort } : {}),
          ...(expand ? { expand } : {}),
          ...(fields ? { fields } : {}),
          skipTotal: false,
        });
        if (firstPage.totalItems > 10_000) {
          throw new Error("Export exceeds 10,000 records; narrow the filter.");
        }
        records.push(...firstPage.items as unknown as Record<string, unknown>[]);
        for (let page = 2; page <= firstPage.totalPages; page += 1) {
          const result = await client.pb.collection(resolved.name).getList(page, 200, {
            ...(compiledFilter ? { filter: compiledFilter } : {}),
            ...(sort ? { sort } : {}),
            ...(expand ? { expand } : {}),
            ...(fields ? { fields } : {}),
            skipTotal: false,
          });
          records.push(...result.items as unknown as Record<string, unknown>[]);
        }

        const safeRecords = redactSecrets(records) as Record<string, unknown>[];
        const source = format === "csv"
          ? serializeCsvRows(safeRecords)
          : JSON.stringify(safeRecords, null, 2);
        assertRecordFileSize(Buffer.byteLength(source, "utf8"), "Export");
        const root = await dataRoot(config);
        const destination = await prepareWritePath(
          root,
          outputPath,
          "Export path must resolve inside PB_MCP_DATA_DIR.",
        );
        const handle = await open(
          destination,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          await handle.writeFile(source);
        } finally {
          await handle.close();
        }
        await appendAudit(config.stateDir, {
          instance: name,
          tool: "pb_records_export",
          arguments: { collection: resolved.name, format, outputPath, filter: compiledFilter, fields, expand },
          outcome: "success",
        });
        return toolResult(`Exported PocketBase records (instance "${name}")`, {
          path: destination,
          collection: resolved.name,
          format,
          recordCount: records.length,
          secretFieldsRedacted: true,
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  const canWrite = Object.values(config.instances).some((instance) => instance.mode !== "readonly");
  if (!canWrite) return;

  server.registerTool(
    "pb_records_import",
    {
      description: "Preview and transactionally import create-only records from a JSON or CSV file inside PB_MCP_DATA_DIR.",
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        sourcePath: z.string().min(1).max(4096),
        format: z.enum(["json", "csv"]).optional(),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, sourcePath, format, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        const file = await readImportFile(config, sourcePath);
        const inferredFormat = format ?? (file.resolved.toLowerCase().endsWith(".csv") ? "csv" : "json");
        let rows: Record<string, unknown>[];
        if (inferredFormat === "csv") {
          rows = parseCsvRows(file.source);
        } else {
          const parsed: unknown = JSON.parse(file.source);
          if (!Array.isArray(parsed) ||
              !parsed.every((row) => row && typeof row === "object" && !Array.isArray(row))) {
            throw new Error("JSON import must contain an array of record objects.");
          }
          rows = parsed as Record<string, unknown>[];
        }
        if (rows.length === 0) throw new Error("Import file contains no records.");
        if (rows.length > 10_000) throw new Error("Import exceeds 10,000 records; split the file.");
        await requireEnabledBatch(client, rows.length);

        const sourceHash = createHash("sha256").update(file.source).digest("hex");
        const preview = { collection: resolved.name, sourcePath: file.resolved, format: inferredFormat, recordCount: rows.length };
        const args = { collection: resolved.name, sourceHash, format: inferredFormat, recordCount: rows.length };
        if (dry_run) {
          return toolResult("Record import dry run", { action: "import", preview, wouldMutate: true });
        }
        if (!confirm_token) {
          return toolResult("Record import preview; call again with the returned confirm_token within 5 minutes.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_records_import",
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
          "pb_records_import",
          args,
          preview,
        );
        return auditedWrite(
          config,
          client,
          name,
          "pb_records_import",
          args,
          async () => {
            const batch = client.pb.createBatch();
            for (const row of rows) batch.collection(resolved.name).create(row);
            return batch.send();
          },
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_records_seed",
    {
      description: "Generate and transactionally seed fake records in an explicitly disposable base collection.",
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        count: z.number().int().min(1).max(1000).default(10),
        overrides: recordDataInput.optional(),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, count, overrides, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        if (client.config.disposable !== true) {
          throw new Error(
            `Seeding requires a disposable instance; set disposable:true in PB_MCP_CONFIG for named instances or PB_MCP_DISPOSABLE=true for the default instance (current instance: "${name}").`,
          );
        }
        const resolved = await writableCollection(client, collection);
        if (resolved.type !== "base") {
          throw new Error(`Seeding is limited to base collections; "${resolved.name}" is a ${resolved.type} collection.`);
        }

        const rows: Record<string, unknown>[] = [];
        for (let index = 0; index < count; index += 1) {
          const row: Record<string, unknown> = {};
          for (const field of resolved.fields) {
            if (field.hidden || field.system || field.name === "id" ||
                field.type === "autodate" || field.type === "file") {
              continue;
            }
            if (field.type === "relation") {
              const target = await client.read(() =>
                client.pb.collections.getOne(field.collectionId));
              const targetRecords = await client.read(() =>
                client.pb.collection(target.name).getList(1, 200, { fields: "id" }));
              if (targetRecords.items.length === 0) {
                if (field.required) {
                  throw new Error(
                    `Required relation "${field.name}" has no records in collection "${target.name}".`,
                  );
                }
                continue;
              }
              const targetId = targetRecords.items[index % targetRecords.items.length].id;
              row[field.name] = Number(field.maxSelect) > 1 ? [targetId] : targetId;
              continue;
            }
            const value = generateSeedValue(field as unknown as Record<string, unknown>, index);
            if (value !== undefined) row[field.name] = value;
            else if (field.required && field.type !== "file") {
              throw new Error(`Unsupported required field type "${field.type}" for "${field.name}".`);
            }
          }
          rows.push({ ...row, ...overrides });
        }

        await requireEnabledBatch(client, rows.length);
        const preview = {
          collection: resolved.name,
          count: rows.length,
          fields: rows[0] ? Object.keys(rows[0]) : [],
          overrides: overrides ?? null,
        };
        const args = {
          collection: resolved.name,
          count,
          overrides: overrides ?? null,
        };
        if (dry_run) {
          return toolResult("Record seed dry run", {
            action: "seed",
            preview,
            wouldMutate: true,
          });
        }
        if (!confirm_token) {
          return toolResult("Record seed preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              name,
              "pb_records_seed",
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
          "pb_records_seed",
          args,
          preview,
        );
        return auditedWrite(
          config,
          client,
          name,
          "pb_records_seed",
          args,
          async () => {
            const batch = client.pb.createBatch();
            for (const row of rows) batch.collection(resolved.name).create(row);
            return batch.send();
          },
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_record_create",
    {
      description: 'Create a record. Requires write or admin mode. Example: {"collection":"posts","data":{"title":"Hello"}}.',
      inputSchema: z.object({ ...commonInput, collection: collectionInput, data: recordDataInput }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, data }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        return auditedWrite(config, client, name, "pb_record_create", { collection, data }, () =>
          client.pb.collection(resolved.name).create(data));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_record_update",
    {
      description: 'Update a record by ID. Requires write or admin mode. Example: {"collection":"posts","id":"RECORD_ID","data":{"title":"Updated"}}.',
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        id: z.string().min(1).max(255),
        data: recordDataInput,
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, id, data }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        return auditedWrite(config, client, name, "pb_record_update", { collection, id, data }, () =>
          client.pb.collection(resolved.name).update(id, data));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_records_bulk_update",
    {
      description: "Preview and transactionally update every record matching a PocketBase filter.",
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        filter: z.string().min(1).max(20_000),
        filterParams: z.record(z.string(), z.unknown()).optional(),
        data: recordDataInput,
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, filter, filterParams, data, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        const compiledFilter = client.pb.filter(filter, filterParams);
        const recordIds = await matchingRecordIds(client, resolved.name, compiledFilter);
        if (recordIds.length === 0) {
          return toolResult("Bulk update matched no records", {
            action: "update",
            collection: resolved.name,
            matchedRecords: 0,
            wouldMutate: false,
          });
        }
        await requireEnabledBatch(client, recordIds.length);
        const preview = {
          collection: resolved.name,
          matchedRecords: recordIds.length,
          data,
        };
        const args = {
          collection: resolved.name,
          filter: compiledFilter,
          recordIds,
          data,
        };
        if (dry_run) {
          return toolResult("Bulk update dry run", {
            action: "update",
            preview,
            wouldMutate: true,
          });
        }
        if (!confirm_token) {
          return toolResult(
            "Bulk update preview; call again with the returned confirm_token within 5 minutes.",
            {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_records_bulk_update",
                args,
                preview,
              ),
            },
          );
        }

        const latestIds = await matchingRecordIds(client, resolved.name, compiledFilter);
        if (latestIds.length === 0) {
          throw new Error("No records match the bulk update filter anymore; preview and confirm again.");
        }
        await requireEnabledBatch(client, latestIds.length);
        const latestArgs = {
          collection: resolved.name,
          filter: compiledFilter,
          recordIds: latestIds,
          data,
        };
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_records_bulk_update",
          latestArgs,
          preview,
        );
        return auditedWrite(
          config,
          client,
          name,
          "pb_records_bulk_update",
          args,
          async () => {
            const batch = client.pb.createBatch();
            for (const id of latestIds) {
              batch.collection(resolved.name).update(id, data);
            }
            return batch.send();
          },
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_record_delete",
    {
      description: 'Preview and then delete a record with its cascade-affected records. Requires write or admin mode and a matching one-time confirm_token. Example: {"collection":"posts","id":"RECORD_ID"}.',
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        id: z.string().min(1).max(255),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, id, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        const args = { collection: resolved.name, id };
        const preview = await deletePreview(client, [{ collection: resolved.name, id }]);
        if (!confirm_token) {
          return toolResult(
            "Delete preview; call again with the returned confirm_token within 5 minutes.",
            {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_record_delete",
                args,
                preview,
              ),
            },
          );
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_record_delete",
          args,
          preview,
        );
        return auditedWrite(config, client, name, "pb_record_delete", args, () =>
          client.pb.collection(resolved.name).delete(id));
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_records_bulk_delete",
    {
      description: "Preview and transactionally delete every record matching a PocketBase filter.",
      inputSchema: z.object({
        ...commonInput,
        collection: collectionInput,
        filter: z.string().min(1).max(20_000),
        filterParams: z.record(z.string(), z.unknown()).optional(),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, filter, filterParams, dry_run, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        const resolved = await writableCollection(client, collection);
        const compiledFilter = client.pb.filter(filter, filterParams);
        const recordIds = await matchingRecordIds(client, resolved.name, compiledFilter);
        if (recordIds.length === 0) {
          return toolResult("Bulk delete matched no records", {
            action: "delete",
            collection: resolved.name,
            matchedRecords: 0,
            wouldMutate: false,
          });
        }
        await requireEnabledBatch(client, recordIds.length);
        const preview = await deletePreview(
          client,
          recordIds.map((id) => ({ collection: resolved.name, id })),
        );
        const args = {
          collection: resolved.name,
          filter: compiledFilter,
          recordIds,
        };
        if (dry_run) {
          return toolResult("Bulk delete dry run", {
            action: "delete",
            preview,
            wouldMutate: true,
          });
        }
        if (!confirm_token) {
          return toolResult(
            "Bulk delete preview; call again with the returned confirm_token within 5 minutes.",
            {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_records_bulk_delete",
                args,
                preview,
              ),
            },
          );
        }

        const latestIds = await matchingRecordIds(client, resolved.name, compiledFilter);
        const latestPreview = await deletePreview(
          client,
          latestIds.map((id) => ({ collection: resolved.name, id })),
        );
        const latestArgs = {
          collection: resolved.name,
          filter: compiledFilter,
          recordIds: latestIds,
        };
        await requireEnabledBatch(client, latestIds.length);
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          name,
          "pb_records_bulk_delete",
          latestArgs,
          latestPreview,
        );
        return auditedWrite(
          config,
          client,
          name,
          "pb_records_bulk_delete",
          args,
          async () => {
            const batch = client.pb.createBatch();
            for (const id of latestIds) {
              batch.collection(resolved.name).delete(id);
            }
            return batch.send();
          },
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_records_batch",
    {
      description: 'Run a transactional batch of record create, update, upsert, or delete operations. Requires write or admin mode; batches containing deletes need a separate preview and confirm_token. Example: {"requests":[{"action":"create","collection":"posts","data":{"title":"Hello"}}]}.',
      inputSchema: z.object({
        ...commonInput,
        requests: z.array(actionSchema).min(1).max(200),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, requests, confirm_token }) => {
      try {
        const { name, client } = instanceClient(clients, instance);
        if (client.config.mode === "readonly") {
          throw new Error(`Instance "${client.config.url}" is readonly; set its mode to write or admin.`);
        }
        for (const request of requests) {
          const collection = await writableCollection(client, request.collection);
          request.collection = collection.name;
        }
        const deletes = requests.filter((request) => request.action === "delete");
        const settings = await client.read(() => client.pb.settings.getAll());
        const batchSettings = settings.batch as { enabled?: unknown; maxRequests?: unknown } | undefined;
        if (batchSettings?.enabled !== true) {
          throw new Error("PocketBase batch API is disabled. Enable batch.enabled in PocketBase settings; no non-atomic fallback was attempted.");
        }
        const maxRequests = typeof batchSettings.maxRequests === "number" ? batchSettings.maxRequests : 0;
        if (maxRequests > 0 && requests.length > maxRequests) {
          throw new Error(`Batch has ${requests.length} requests, exceeding PocketBase batch.maxRequests (${maxRequests}); split it explicitly.`);
        }

        if (deletes.length > 0) {
          if (deletes.length !== requests.length) {
            throw new Error(
              "Delete-containing batches must contain deletes only. Use separate non-delete and delete batches.",
            );
          }
          const args = { requests };
          const preview = await deletePreview(
            client,
            deletes.map(({ collection, id }) => ({ collection, id })),
          );
          if (!confirm_token) {
            return toolResult(
              "Batch delete preview; call again with the returned confirm_token within 5 minutes.",
              {
                action: "preview",
                ...preview,
                confirm_token: createConfirmation(
                  config.confirmationSecret,
                  name,
                  "pb_records_batch",
                  args,
                  preview,
                ),
              },
            );
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_records_batch",
            args,
            preview,
          );
        } else if (confirm_token) {
          throw new Error("confirm_token is only accepted for a delete-containing batch.");
        }

        return auditedWrite(config, client, name, "pb_records_batch", { requests }, async () => {
          const batch = client.pb.createBatch();
          for (const request of requests) {
            const collectionBatch = batch.collection(request.collection);
            if (request.action === "create") collectionBatch.create(request.data);
            else if (request.action === "update") collectionBatch.update(request.id, request.data);
            else if (request.action === "upsert") collectionBatch.upsert(request.data);
            else collectionBatch.delete(request.id);
          }
          return batch.send();
        });
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
}
