import { McpServer } from "@modelcontextprotocol/server";
import { randomBytes } from "node:crypto";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { consumeConfirmation, createConfirmation, requireConfirmation, stableJson } from "../safety/confirmation.js";
import { deletePreview, hasCascadeRelation, MAX_PREVIEW_AFFECTED_RECORDS } from "../safety/delete-preview.js";
import { toolOutputSchema, toolResult } from "../util/output.js";
import { changedRuleFields, newlyPublicRules, pickRules } from "../util/rules.js";
import {
  auditedWrite,
  destructiveAnnotations,
  errorMessage,
  instanceClient,
  readAnnotations,
  toolError,
  writeAnnotations,
} from "./shared.js";

const instanceInput = z.string().min(1).max(63).optional();
const collectionInput = z.string().min(1).max(255);
const fieldInput = z.record(z.string(), z.unknown());
const collectionDataInput = z.record(z.string(), z.unknown());
const BLOCKED_VIEW_TABLES = /\b(_superusers|_collections|_mfas|_otps|_authorigins|_externalauths|_params)\b/i;

function assertSafeViewQuery(query: string, tool = "pb_view_preview"): void {
  if (BLOCKED_VIEW_TABLES.test(query)) {
    throw new Error(`${tool} cannot query PocketBase internal system tables.`);
  }
}

// Handlers also call client.pb directly, which does not log in by itself.
async function adminClient(clients: Map<string, PocketBaseClient>, instance?: string) {
  const found = instanceClient(clients, instance, "admin");
  await found.client.ensureAuthentication();
  return found;
}

interface CollectionDiff {
  create: unknown[];
  delete: unknown[];
  change: unknown[];
}

export function diffCollections(source: unknown, target: unknown): CollectionDiff {
  const sourceCollections = Array.isArray(source) ? source as Array<Record<string, unknown>> : [];
  const targetCollections = Array.isArray(target) ? target as Array<Record<string, unknown>> : [];
  const sourceByName = new Map(sourceCollections.map((item) => [String(item.name), item]));
  const targetByName = new Map(targetCollections.map((item) => [String(item.name), item]));
  return {
    create: targetCollections
      .filter((item) => !sourceByName.has(String(item.name)))
      .map((item) => item.name),
    delete: sourceCollections
      .filter((item) => !targetByName.has(String(item.name)))
      .map((item) => item.name),
    change: targetCollections
      .filter((item) => {
        const sourceItem = sourceByName.get(String(item.name));
        return sourceItem !== undefined &&
          stableJson(sourceItem) !== stableJson(item);
      })
      .map((item) => item.name),
  };
}

export function mergeCollectionFields(
  existing: Array<Record<string, unknown>>,
  replacement: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return replacement.map((field) => {
    const id = typeof field.id === "string" ? field.id : undefined;
    const name = typeof field.name === "string" ? field.name : "";
    const existingField = id
      ? existing.find((item) => item.id === id)
      : existing.find((item) => item.name === name);
    return existingField
      ? { ...existingField, ...field, id: String(existingField.id), name: String(field.name ?? existingField.name) }
      : field;
  });
}

export function schemaBackupBasename(now = Date.now()): string {
  return `mcp_m3_${now}.zip`;
}

function fieldExposureOrNarrowingChanges(
  existingFields: Array<Record<string, unknown>>,
  nextFields: Array<Record<string, unknown>>,
): { unhiddenFields: string[]; narrowedFields: string[] } {
  const unhiddenFields: string[] = [];
  const narrowedFields: string[] = [];
  for (const current of existingFields) {
    const currentId = typeof current.id === "string" ? current.id : undefined;
    const currentName = typeof current.name === "string" ? current.name : "";
    const next = nextFields.find((item) =>
      currentId && typeof item.id === "string" ? item.id === currentId : item.name === currentName,
    );
    if (!next) continue;
    const label = currentName || (typeof next.name === "string" ? next.name : "");
    if (current.hidden === true && next.hidden !== true) {
      unhiddenFields.push(label);
    }
    const typeChanged = next.type !== undefined && next.type !== current.type;
    const maxSelectShrank =
      typeof current.maxSelect === "number" &&
      typeof next.maxSelect === "number" &&
      current.maxSelect > 1 &&
      next.maxSelect > 0 &&
      next.maxSelect < current.maxSelect;
    const narrowedToInt = current.onlyInt !== true && next.onlyInt === true;
    const maxShrank =
      typeof current.max === "number" &&
      typeof next.max === "number" &&
      next.max > 0 &&
      (current.max === 0 || next.max < current.max);
    const minIncreased =
      typeof current.min === "number" &&
      typeof next.min === "number" &&
      next.min > current.min;
    const nextValues = Array.isArray(next.values) ? next.values : undefined;
    const removedSelectValues =
      Array.isArray(current.values) &&
      nextValues !== undefined &&
      current.values.some((val) => typeof val === "string" && !nextValues.includes(val));
    if (typeChanged || maxSelectShrank || narrowedToInt || maxShrank || minIncreased || removedSelectValues) {
      narrowedFields.push(label);
    }
  }
  return { unhiddenFields, narrowedFields };
}

async function resolveRelations(
  client: PocketBaseClient,
  fields: unknown,
): Promise<unknown> {
  if (!Array.isArray(fields)) return fields;
  const collections = await client.pb.collections.getFullList();
  const byName = new Map(collections.map((collection) => [collection.name, collection]));
  const byId = new Map(collections.map((collection) => [collection.id, collection]));
  return fields.map((field) => {
    if (!field || typeof field !== "object") return field;
    const result = { ...(field as Record<string, unknown>) };
    if (typeof result.name !== "string" || typeof result.type !== "string") {
      throw new Error("Every collection field requires name and type.");
    }
    if (typeof result.id !== "string" || result.id.length === 0) {
      result.id = randomBytes(8).toString("hex");
    }
    result.system = typeof result.system === "boolean" ? result.system : false;
    result.presentable = typeof result.presentable === "boolean" ? result.presentable : false;
    result.hidden = typeof result.hidden === "boolean" ? result.hidden : false;
    if (result.type !== "relation") return result;
    const target = typeof result.collection === "string"
      ? result.collection
      : typeof result.collectionId === "string"
        ? result.collectionId
        : undefined;
    if (target) {
      const resolved = byName.get(target) ?? byId.get(target);
      if (resolved) {
        result.collectionId = resolved.id;
        delete result.collection;
      } else if (typeof result.collection === "string") {
        throw new Error(`Relation target collection "${target}" was not found.`);
      }
    }
    if (!result.collectionId) {
      throw new Error("Relation fields require a collection or collectionId target.");
    }
    return result;
  });
}

async function collectionPreview(
  client: PocketBaseClient,
  collectionName: string,
  options?: { includeCascades?: boolean },
): Promise<{
  collection: string;
  recordCount: number;
  fileReferenceCount: number;
  affectedRecords?: number;
  recordsByCollection?: Record<string, number>;
  affectedFileReferences?: number;
}> {
  const collection = await client.pb.collections.getOne(collectionName);
  const records = await client.pb.collection(collection.name).getList(1, 200, {
    fields: "id",
    skipTotal: false,
  });
  let fileReferenceCount = 0;
  const fileFields = collection.fields
    .filter((field) => field.type === "file")
    .map((field) => field.name);
  if (fileFields.length > 0) {
    for (let page = 1; page <= records.totalPages; page += 1) {
      const result = await client.pb.collection(collection.name).getList(page, 200, {
        fields: ["id", ...fileFields].join(","),
      });
      for (const record of result.items) {
        for (const fieldName of fileFields) {
          const value = record[fieldName];
          if (typeof value === "string" && value.length > 0) fileReferenceCount += 1;
          else if (Array.isArray(value)) {
            fileReferenceCount += value.filter((item) => typeof item === "string" && item.length > 0).length;
          }
        }
      }
    }
  }
  if (!options?.includeCascades) {
    return { collection: collection.name, recordCount: records.totalItems, fileReferenceCount };
  }
  if (records.totalItems === 0) {
    return {
      collection: collection.name,
      recordCount: 0,
      fileReferenceCount,
      affectedRecords: 0,
      recordsByCollection: {},
      affectedFileReferences: 0,
    };
  }
  const allCollections = await client.pb.collections.getFullList();
  if (!hasCascadeRelation(allCollections, collection.id)) {
    return {
      collection: collection.name,
      recordCount: records.totalItems,
      fileReferenceCount,
      affectedRecords: records.totalItems,
      recordsByCollection: { [collection.name]: records.totalItems },
      affectedFileReferences: fileReferenceCount,
    };
  }
  if (records.totalItems > MAX_PREVIEW_AFFECTED_RECORDS) {
    throw new Error(
      `Collection preview exceeds ${MAX_PREVIEW_AFFECTED_RECORDS} records with cascade relations; refusing an incomplete cascade preview.`,
    );
  }
  const ids = records.items.map((item) => item.id);
  for (let page = 2; page <= records.totalPages; page += 1) {
    const result = await client.pb.collection(collection.name).getList(page, 200, {
      fields: "id",
    });
    ids.push(...result.items.map((item) => item.id));
  }
  const cascade = await deletePreview(
    client,
    ids.map((id) => ({ collection: collection.name, id })),
    allCollections,
  );
  return {
    collection: collection.name,
    recordCount: records.totalItems,
    fileReferenceCount,
    affectedRecords: cascade.affectedRecords,
    recordsByCollection: cascade.recordsByCollection,
    affectedFileReferences: cascade.affectedFileReferences,
  };
}

async function auditedSchemaWrite(
  config: AppConfig,
  client: PocketBaseClient,
  instance: string,
  tool: string,
  args: unknown,
  operation: () => Promise<unknown>,
  backup: boolean,
) {
  if (backup) {
    try {
      const basename = schemaBackupBasename();
      await client.write(() => client.pb.backups.create(basename));
    } catch (error) {
      return toolError(`Automatic pre-change backup failed: ${errorMessage(error)} Schema change was not applied.`);
    }
  }

  return auditedWrite(config, client, instance, tool, args, operation);
}

export function registerSchemaWriteTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (!config.toolsets.includes("schema")) return;
  if (!Object.values(config.instances).some((instance) => instance.mode === "admin")) return;

  server.registerTool(
    "pb_collection_create",
    {
      description: 'Create a PocketBase collection. Admin mode only. Use dry_run first. Example: {"name":"posts","type":"base","fields":[{"name":"title","type":"text"}]}.',
      inputSchema: z.object({
        instance: instanceInput,
        name: z.string().min(1).max(255).optional(),
        type: z.enum(["base", "auth", "view"]).optional(),
        fields: z.array(fieldInput).max(500).optional(),
        data: collectionDataInput.optional(),
        dry_run: z.boolean().default(false),
        confirm_token: z.string().min(1).max(4096).optional(),
      }).refine(
        ({ name, data }) => name !== undefined || data !== undefined,
        { message: "Provide name or data.", path: ["name"] },
      ),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, name, type, fields, data, dry_run, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        if (typeof data?.viewQuery === "string") {
          assertSafeViewQuery(data.viewQuery, "pb_collection_create");
        }
        const scaffolds = await client.read(() => client.pb.collections.getScaffolds());
        const requestedType = type ?? (typeof data?.type === "string" ? data.type : "base");
        if (requestedType !== "base" && requestedType !== "auth" && requestedType !== "view") {
          throw new Error(`Unsupported collection type "${requestedType}".`);
        }
        const scaffold = scaffolds[requestedType];
        if (!scaffold) throw new Error(`PocketBase returned no scaffold for ${requestedType}.`);
        const collectionName = name ?? (typeof data?.name === "string" ? data.name : "");
        if (!collectionName) throw new Error("Collection name is required.");
        const body: Record<string, unknown> = {
          ...scaffold,
          ...data,
          name: collectionName,
          type: requestedType,
        };
        if (typeof body.viewQuery === "string") {
          assertSafeViewQuery(body.viewQuery, "pb_collection_create");
        }
        const requestedFields = fields ?? (Array.isArray(body.fields) ? body.fields : []);
        if (requestedFields.length > 0) {
          const customFields = await resolveRelations(client, requestedFields);
          if (requestedType === "base" || requestedType === "auth") {
            const scaffoldFields = Array.isArray(scaffold.fields)
              ? scaffold.fields as Array<Record<string, unknown>>
              : [];
            const custom = (customFields as Array<Record<string, unknown>>)
              .filter((field) =>
                field.name !== "id" &&
                field.name !== "created" &&
                field.name !== "updated");
            const baseFields = requestedType === "base"
              ? [
                  {
                    id: randomBytes(8).toString("hex"),
                    name: "created",
                    type: "autodate",
                    system: false,
                    hidden: false,
                    presentable: false,
                    onCreate: true,
                    onUpdate: false,
                  },
                  {
                    id: randomBytes(8).toString("hex"),
                    name: "updated",
                    type: "autodate",
                    system: false,
                    hidden: false,
                    presentable: false,
                    onCreate: true,
                    onUpdate: true,
                  },
                ]
              : [];
            body.fields = [
              ...scaffoldFields,
              ...custom,
              ...baseFields,
            ];
          } else {
            body.fields = customFields;
          }
        }
        if (dry_run) {
          return toolResult("Collection creation dry run", {
            action: "create",
            collection: collectionName,
            type: requestedType,
            body,
            wouldMutate: true,
          });
        }
        // SAFETY: SDK models are plain JSON objects.
        const newlyPublic = newlyPublicRules(scaffold as unknown as Record<string, unknown>, body);
        const viewQuery = typeof body.viewQuery === "string" && body.viewQuery.trim().length > 0
          ? body.viewQuery
          : undefined;
        if (newlyPublic.length > 0 || viewQuery !== undefined) {
          const args = { name: collectionName, type: requestedType, fields, data };
          const preview = {
            collection: collectionName,
            newlyPublic,
            ...(viewQuery !== undefined ? { viewQuery } : {}),
          };
          if (!confirm_token) {
            return toolResult(
              viewQuery !== undefined && newlyPublic.length === 0
                ? "View collection creation preview; call again with confirm_token."
                : "This opens rules to everyone; call again with confirm_token.",
              {
                action: "preview",
                ...preview,
                confirm_token: createConfirmation(
                  config.confirmationSecret, instanceName, "pb_collection_create", args, preview),
              },
            );
          }
          await consumeConfirmation(
            config.stateDir, config.confirmationSecret, confirm_token,
            instanceName, "pb_collection_create", args, preview);
        }
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_collection_create",
          { name: collectionName, type: requestedType, data },
          () => client.pb.collections.create(body),
          false,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_collection_update",
    {
      description: 'Update a collection definition. Admin mode only. A full fields array replaces fields; omitted fields are removed. Use dry_run first. Example: {"collection":"posts","data":{"name":"articles"}}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        data: collectionDataInput,
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, data, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const body: Record<string, unknown> = { ...existing, ...data };
        if (typeof body.viewQuery === "string") {
          assertSafeViewQuery(body.viewQuery, "pb_collection_update");
        }
        if (Array.isArray(body.fields)) {
          body.fields = await resolveRelations(
            client,
            mergeCollectionFields(
              // SAFETY: SDK field objects are plain JSON objects.
              existing.fields as unknown as Array<Record<string, unknown>>,
              body.fields as Array<Record<string, unknown>>,
            ),
          );
        }
        const existingFields = existing.fields as Array<{ id: string; name: string }>;
        const newFields = Array.isArray(body.fields)
          ? body.fields as Array<{ id?: string; name: string }>
          : existingFields;
        const removedFields = existingFields.filter((field) =>
          !newFields.some((item) => item.id ? item.id === field.id : item.name === field.name));
        // SAFETY: SDK models are plain JSON objects.
        const existingRecord = existing as unknown as Record<string, unknown>;
        const fieldChanges = Array.isArray(data.fields)
          ? fieldExposureOrNarrowingChanges(
              existingFields as unknown as Array<Record<string, unknown>>,
              newFields as Array<Record<string, unknown>>,
            )
          : { unhiddenFields: [], narrowedFields: [] };
        const viewQueryChanged = typeof body.viewQuery === "string" &&
          body.viewQuery !== (typeof existingRecord.viewQuery === "string" ? existingRecord.viewQuery : undefined);
        const preview = {
          collection: existing.name,
          renamedTo: typeof body.name === "string" ? body.name : existing.name,
          removedFields: removedFields.map((field) => field.name),
          removedFieldCount: removedFields.length,
          unhiddenFields: fieldChanges.unhiddenFields,
          narrowedFields: fieldChanges.narrowedFields,
          newlyPublic: newlyPublicRules(existingRecord, body),
          changedRules: changedRuleFields(existingRecord, body),
          viewQueryChanged,
          ...(viewQueryChanged ? { viewQuery: body.viewQuery } : {}),
        };
        if (dry_run) {
          return toolResult("Collection update dry run", {
            action: "update",
            preview,
            body,
            wouldMutate: true,
          });
        }
        if (
          removedFields.length > 0 ||
          preview.newlyPublic.length > 0 ||
          preview.changedRules.length > 0 ||
          viewQueryChanged ||
          fieldChanges.unhiddenFields.length > 0 ||
          fieldChanges.narrowedFields.length > 0
        ) {
          if (!confirm_token) {
            return toolResult("Collection update preview; removing/unhiding/narrowing fields, changing rules, or updating viewQuery requires a confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                instanceName,
                "pb_collection_update",
                { collection, data, create_backup },
                preview,
              ),
              create_backup,
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            instanceName,
            "pb_collection_update",
            { collection, data, create_backup },
            preview,
          );
        }
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_collection_update",
          { collection, data },
          () => client.pb.collections.update(existing.id, body),
          (removedFields.length > 0 || fieldChanges.narrowedFields.length > 0) && create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_collection_delete",
    {
      description: 'Preview and delete a collection. Admin mode only, destructive, with one-time confirmation and automatic backup. Example: {"collection":"posts"}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const preview = await collectionPreview(client, collection, { includeCascades: true });
        if (dry_run) {
          return toolResult("Collection delete dry run", {
            action: "delete",
            preview,
            wouldMutate: true,
          });
        }
        const args = { collection, create_backup };
        if (!confirm_token) {
          return toolResult("Collection delete preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              instanceName,
              "pb_collection_delete",
              args,
              preview,
            ),
            create_backup,
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          instanceName,
          "pb_collection_delete",
          args,
          preview,
        );
        const resolved = await client.pb.collections.getOne(collection);
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_collection_delete",
          args,
          () => client.pb.collections.delete(resolved.id),
          create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_collection_truncate",
    {
      description: 'Preview and delete every record in a collection. Admin mode only, destructive, with confirmation. Example: {"collection":"posts"}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const preview = await collectionPreview(client, collection, { includeCascades: true });
        if (dry_run) {
          return toolResult("Collection truncate dry run", {
            action: "truncate",
            preview,
            wouldMutate: true,
          });
        }
        const args = { collection, create_backup };
        if (!confirm_token) {
          return toolResult("Collection truncate preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              instanceName,
              "pb_collection_truncate",
              args,
              preview,
            ),
            create_backup,
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          instanceName,
          "pb_collection_truncate",
          args,
          preview,
        );
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_collection_truncate",
          args,
          () => client.pb.collections.truncate(collection),
          create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_field_add",
    {
      description: 'Add one field while preserving existing field IDs. Admin mode only. Example: {"collection":"posts","field":{"name":"slug","type":"text","required":true}}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        field: fieldInput,
        dry_run: z.boolean().default(false),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, field, dry_run }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const normalizedField = await resolveRelations(client, [field]);
        const fields = [...existing.fields, ...(normalizedField as Array<Record<string, unknown>>)];
        if (dry_run) {
          return toolResult("Field add dry run", { action: "add", collection, field: fields.at(-1), wouldMutate: true });
        }
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_field_add",
          { collection, field },
          () => client.pb.collections.update(existing.id, { ...existing, fields }),
          false,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_field_update",
    {
      description: 'Rename or update one field while keeping its ID. Type changes and removals require confirmation. Admin mode only.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        field: z.string().min(1).max(255),
        data: fieldInput,
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, field, data, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const current = existing.fields.find((item) => item.id === field || item.name === field);
        if (!current) throw new Error(`Field "${field}" was not found in collection "${collection}".`);
        const incoming = await resolveRelations(client, [{ ...current, ...data }]);
        const updatedField = (incoming as Array<Record<string, unknown>>)[0];
        const fields = existing.fields.map((item) => item.id === current.id ? updatedField : item);
        const changes = fieldExposureOrNarrowingChanges(
          [current as unknown as Record<string, unknown>],
          [updatedField!],
        );
        const unhidden = changes.unhiddenFields.length > 0;
        const destructive = updatedField.type !== current.type || changes.narrowedFields.length > 0;
        const preview = {
          collection,
          field: current.name,
          renamedTo: typeof updatedField.name === "string" ? updatedField.name : current.name,
          changedTypeFrom: current.type,
          changedTypeTo: updatedField.type,
          unhidden,
          potentiallyDropsData: destructive,
        };
        if (dry_run) {
          return toolResult("Field update dry run", { action: "update", preview, fields, wouldMutate: true });
        }
        if (destructive || unhidden) {
          if (!confirm_token) {
            return toolResult(
              unhidden && !destructive
                ? "Field unhiding preview; call again with confirm_token."
                : "Field change preview; call again with confirm_token.",
              {
                action: "preview",
                ...preview,
                confirm_token: createConfirmation(
                  config.confirmationSecret,
                  instanceName,
                  "pb_field_update",
                  { collection, field, data, create_backup },
                  preview,
                ),
                create_backup,
              },
            );
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            instanceName,
            "pb_field_update",
            { collection, field, data, create_backup },
            preview,
          );
        }
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_field_update",
          { collection, field, data },
          () => client.pb.collections.update(existing.id, { ...existing, fields }),
          destructive && create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_field_remove",
    {
      description: 'Preview and remove one field. Admin mode only, destructive, with confirmation and automatic backup. Example: {"collection":"posts","field":"legacy"}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        field: z.string().min(1).max(255),
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, field, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const current = existing.fields.find((item) => item.id === field || item.name === field);
        if (!current) throw new Error(`Field "${field}" was not found in collection "${collection}".`);
        const preview = await collectionPreview(client, collection);
        const args = { collection, field, create_backup };
        if (dry_run) {
          return toolResult("Field remove dry run", {
            action: "remove",
            ...preview,
            field: current.name,
            wouldMutate: true,
          });
        }
        if (!confirm_token) {
          return toolResult("Field remove preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            field: current.name,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              instanceName,
              "pb_field_remove",
              args,
              { ...preview, field: current.name },
            ),
            create_backup,
          });
        }
        const confirmedPreview = { ...preview, field: current.name };
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          instanceName,
          "pb_field_remove",
          args,
          confirmedPreview,
        );
        const fields = existing.fields.filter((item) => item.id !== current.id);
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_field_remove",
          args,
          () => client.pb.collections.update(existing.id, { ...existing, fields }),
          create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_index_add",
    {
      description: 'Add an index to a collection. Admin mode only. Example: {"collection":"posts","index":"CREATE INDEX idx_posts_title ON posts (title)"}.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        index: z.string().min(1).max(10_000),
        dry_run: z.boolean().default(false),
      }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, collection, index, dry_run }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const indexes = [...existing.indexes];
        if (!indexes.includes(index)) indexes.push(index);
        if (dry_run) {
          return toolResult("Index add dry run", { action: "add", collection, index, wouldMutate: true });
        }
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_index_add",
          { collection, index },
          () => client.pb.collections.update(existing.id, { ...existing, indexes }),
          false,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_index_remove",
    {
      description: 'Remove an index by exact SQL text or index name. Admin mode only.',
      inputSchema: z.object({
        instance: instanceInput,
        collection: collectionInput,
        index: z.string().min(1).max(10_000),
        dry_run: z.boolean().default(false),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collection, index, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getOne(collection);
        const exact = existing.indexes.find((item) => item === index);
        const byName = existing.indexes.find((item) => {
          const match = item.match(/INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"\[]?([^\s`"\]]+)/i);
          return match?.[1] === index;
        });
        const matched = exact ?? byName;
        if (!matched) throw new Error(`Index "${index}" was not found in collection "${collection}".`);
        if (dry_run) {
          return toolResult("Index remove dry run", { action: "remove", collection, index: matched, wouldMutate: true });
        }
        const args = { collection, index: matched, create_backup };
        const preview = { collection, index: matched };
        if (!confirm_token) {
          return toolResult("Index remove preview; call again with confirm_token.", {
            action: "preview",
            ...preview,
            confirm_token: createConfirmation(
              config.confirmationSecret,
              instanceName,
              "pb_index_remove",
              args,
              preview,
            ),
            create_backup,
          });
        }
        await consumeConfirmation(
          config.stateDir,
          config.confirmationSecret,
          confirm_token,
          instanceName,
          "pb_index_remove",
          args,
          preview,
        );
        const indexes = existing.indexes.filter((item) => item !== matched);
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_index_remove",
          args,
          () => client.pb.collections.update(existing.id, { ...existing, indexes }),
          create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  if (config.toolsets.includes("sql")) {
    server.registerTool(
      "pb_view_preview",
      {
        description: 'Execute a view SQL query for a preview and return sample rows. Requires admin mode, sql toolset, and confirmation.',
        inputSchema: z.object({
          instance: instanceInput,
          query: z.string().min(1).max(100_000),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, query, confirm_token }) => {
        try {
          const { name: instanceName, client } = await adminClient(clients, instance);
          assertSafeViewQuery(query);
          const pending = await requireConfirmation({
            stateDir: config.stateDir,
            secret: config.confirmationSecret,
            token: confirm_token,
            instance: instanceName,
            action: "pb_view_preview",
            args: { query },
            preview: { query },
            message: "View query preview; call again with confirm_token.",
          });
          if (pending) return pending;
          const rows = await client.read(() => client.pb.collections.dryRunViewQuery(query));
          return toolResult(`View query preview (instance "${instanceName}")`, rows);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );
  }

  server.registerTool(
    "pb_schema_export",
    {
      description: 'Export the live collection definitions for schema diff or import. Admin mode only.',
      inputSchema: z.object({
        instance: instanceInput,
        fields: z.string().max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ instance, fields }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const collections = await client.read(() =>
          client.pb.collections.getFullList(fields === undefined ? {} : { fields }));
        return toolResult(`PocketBase schema export (instance "${instanceName}")`, collections);
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_schema_diff",
    {
      description: 'Compare collection names and definitions between two configured instances. Admin mode only.',
      inputSchema: z.object({
        sourceInstance: z.string().min(1).max(63).optional(),
        targetInstance: z.string().min(1).max(63).optional(),
        source: z.array(collectionDataInput).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: readAnnotations,
    },
    async ({ sourceInstance, targetInstance, source }) => {
      try {
        const sourceClient = source === undefined
          ? await adminClient(clients, sourceInstance)
          : undefined;
        const target = await adminClient(clients, targetInstance);
        const sourceCollections = source ??
          (await sourceClient!.client.read(() => sourceClient!.client.pb.collections.getFullList()));
        const targetCollections = await target.client.read(() =>
          target.client.pb.collections.getFullList());
        return toolResult(
          `Schema diff (${sourceInstance ?? "provided source"} -> ${targetInstance ?? "default"})`,
          diffCollections(sourceCollections, targetCollections),
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );

  server.registerTool(
    "pb_schema_import",
    {
      description: 'Import collection definitions. Admin mode only. deleteMissing defaults false and is destructive. Use dry_run first.',
      inputSchema: z.object({
        instance: instanceInput,
        collections: z.array(collectionDataInput).min(1).max(500),
        deleteMissing: z.boolean().default(false),
        dry_run: z.boolean().default(true),
        create_backup: z.boolean().default(true),
        confirm_token: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: toolOutputSchema,
      annotations: destructiveAnnotations,
    },
    async ({ instance, collections, deleteMissing, dry_run, create_backup, confirm_token }) => {
      try {
        const { name: instanceName, client } = await adminClient(clients, instance);
        const existing = await client.pb.collections.getFullList();
        const importedNames = new Set(collections.map((item) => String(item.name)));
        const missing = existing.filter((item) => !importedNames.has(item.name));
        const existingByName = new Map(existing.map((item) => [item.name, item]));
        // Match fields by name when no id is given, or PocketBase would drop and recreate the column.
        const merged = collections.map((item) => {
          const current = existingByName.get(String(item.name));
          return current && Array.isArray(item.fields)
            ? {
                ...item,
                fields: mergeCollectionFields(
                  // SAFETY: SDK field objects are plain JSON objects.
                  current.fields as unknown as Array<Record<string, unknown>>,
                  item.fields as Array<Record<string, unknown>>,
                ),
              }
            : item;
        });
        const removedFieldNames = deleteMissing
          ? merged.flatMap((item) => {
              const current = existingByName.get(String(item.name));
              if (!current || !Array.isArray(item.fields)) return [];
              const kept = item.fields as Array<Record<string, unknown>>;
              return current.fields
                .filter((field) => !field.system && !kept.some((entry) =>
                  entry.id ? entry.id === field.id : entry.name === field.name))
                .map((field) => `${current.name}.${field.name}`);
            })
          : [];
        const missingFieldNames = missing.flatMap((item) =>
          item.fields.map((field) => `${item.name}.${field.name}`));
        const missingFileFields = missing.flatMap((item) =>
          item.fields
            .filter((field) => field.type === "file")
            .map((field) => `${item.name}.${field.name}`));
        let missingFileReferenceCount = 0;
        if (deleteMissing) {
          for (const item of missing) {
            const fileFields = item.fields
              .filter((field) => field.type === "file")
              .map((field) => field.name);
            if (fileFields.length === 0) continue;
            const first = await client.pb.collection(item.name).getList(1, 200, {
              fields: ["id", ...fileFields].join(","),
            });
            for (let page = 1; page <= first.totalPages; page += 1) {
              const pageResult = page === 1
                ? first
                : await client.pb.collection(item.name).getList(page, 200, {
                    fields: ["id", ...fileFields].join(","),
                  });
              for (const record of pageResult.items) {
                for (const fieldName of fileFields) {
                  const value = record[fieldName];
                  if (typeof value === "string" && value.length > 0) missingFileReferenceCount += 1;
                  else if (Array.isArray(value)) {
                    missingFileReferenceCount += value.filter((entry) =>
                      typeof entry === "string" && entry.length > 0).length;
                  }
                }
              }
            }
          }
        }
        const newlyPublic = merged.flatMap((item: Record<string, unknown>) => {
          // authRule "" is PocketBase's default for new auth collections.
          // SAFETY: SDK models are plain JSON objects.
          const current = existingByName.get(String(item.name)) as unknown as Record<string, unknown> | undefined;
          const before = current ?? { authRule: "" };
          return newlyPublicRules(before, { ...current, ...item }).map((rule) => `${String(item.name)}.${rule}`);
        });
        const changedRules = merged.flatMap((item: Record<string, unknown>) => {
          const current = existingByName.get(String(item.name)) as unknown as Record<string, unknown> | undefined;
          if (current) {
            return changedRuleFields(current, { ...current, ...item }).map((rule) => `${String(item.name)}.${rule}`);
          }
          const defaults: Record<string, unknown> = {
            listRule: null,
            viewRule: null,
            createRule: null,
            updateRule: null,
            deleteRule: null,
            authRule: "",
            manageRule: null,
          };
          const importedRules = pickRules(item);
          return changedRuleFields(defaults, { ...defaults, ...importedRules })
            .map((rule) => `${String(item.name)}.${rule}`);
        });
        for (const item of merged) {
          const viewQuery = (item as Record<string, unknown>).viewQuery;
          if (typeof viewQuery === "string") {
            assertSafeViewQuery(viewQuery, "pb_schema_import");
          }
        }
        const changedViewQueries = merged.flatMap((item: Record<string, unknown>) => {
          const nextQuery = typeof item.viewQuery === "string" && item.viewQuery.trim().length > 0
            ? item.viewQuery
            : undefined;
          if (!nextQuery) return [];
          const current = existingByName.get(String(item.name)) as unknown as Record<string, unknown> | undefined;
          const prevQuery = current && typeof current.viewQuery === "string" ? current.viewQuery : undefined;
          return nextQuery !== prevQuery ? [String(item.name)] : [];
        });
        const unhiddenFieldNames: string[] = [];
        const narrowedFieldNames: string[] = [];
        for (const item of merged as Array<Record<string, unknown>>) {
          const current = existingByName.get(String(item.name));
          if (!current || !Array.isArray(item.fields)) continue;
          const changes = fieldExposureOrNarrowingChanges(
            current.fields as unknown as Array<Record<string, unknown>>,
            item.fields as Array<Record<string, unknown>>,
          );
          for (const fieldName of changes.unhiddenFields) {
            unhiddenFieldNames.push(`${current.name}.${fieldName}`);
          }
          for (const fieldName of changes.narrowedFields) {
            narrowedFieldNames.push(`${current.name}.${fieldName}`);
          }
        }
        const preview = {
          newlyPublic,
          changedRules,
          changedViewQueries,
          unhiddenFieldNames,
          narrowedFieldNames,
          deleteMissing,
          importedCollectionCount: collections.length,
          missingCollectionNames: missing.map((item) => item.name),
          missingFieldNames,
          removedFieldNames,
          missingFileFields,
          missingFileReferenceCount,
          missingRecordCount: deleteMissing
            ? (await Promise.all(missing.map(async (item) =>
              (await client.pb.collection(item.name).getList(1, 1, { fields: "id", skipTotal: false }))
                .totalItems))).reduce((sum, count) => sum + count, 0)
            : 0,
        };
        if (dry_run) {
          return toolResult("Schema import dry run", { action: "import", preview, wouldMutate: true });
        }
        if (
          deleteMissing ||
          newlyPublic.length > 0 ||
          changedRules.length > 0 ||
          changedViewQueries.length > 0 ||
          unhiddenFieldNames.length > 0 ||
          narrowedFieldNames.length > 0
        ) {
          if (!confirm_token) {
            return toolResult("Schema import preview (deletes, rule/field changes, or view queries); call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                instanceName,
                "pb_schema_import",
                { collections, deleteMissing, create_backup },
                preview,
              ),
              create_backup,
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            instanceName,
            "pb_schema_import",
            { collections, deleteMissing, create_backup },
            preview,
          );
        }
        const resolvedCollections = await Promise.all(merged.map(async (item: Record<string, unknown>) => ({
          ...item,
          ...(Array.isArray(item.fields)
            ? { fields: await resolveRelations(client, item.fields) }
            : {}),
        })));
        return auditedSchemaWrite(
          config,
          client,
          instanceName,
          "pb_schema_import",
          { collections, deleteMissing },
          () => client.pb.collections.import(resolvedCollections as never, deleteMissing),
          (deleteMissing || narrowedFieldNames.length > 0) && create_backup,
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
}
