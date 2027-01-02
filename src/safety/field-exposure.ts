import type { CollectionModel } from "pocketbase";
import type { PocketBaseClient } from "../pb/client.js";
import { isSecretKey } from "../util/output.js";

const FILTER_LITERALS = new Set(["true", "false", "null"]);
const BUILTIN_SAFE_FIELDS = new Set(["id", "created", "updated", "collectionId", "collectionName"]);
const KNOWN_AT_MACROS = new Set([
  "@now",
  "@second",
  "@minute",
  "@hour",
  "@weekday",
  "@day",
  "@month",
  "@year",
  "@yesterday",
  "@tomorrow",
  "@todayStart",
  "@todayEnd",
  "@monthStart",
  "@monthEnd",
  "@yearStart",
  "@yearEnd",
  "@rowid",
  "@random",
]);
const FILTER_PATH_REGEX =
  /(?<![A-Za-z0-9_.:])(@?[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)*(?:\.[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)*)*)/g;

function stripFilterLiteralsAndPlaceholders(filter: string): string {
  let out = "";
  let i = 0;
  while (i < filter.length) {
    const ch = filter[i]!;
    // PocketBase treats // outside strings and placeholders as a line comment up to \n.
    if (ch === "/" && filter[i + 1] === "/") {
      out += " ";
      i += 2;
      while (i < filter.length && filter[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      out += " ";
      i += 1;
      while (i < filter.length) {
        const inner = filter[i]!;
        if (inner === "\\") {
          i += 2;
          continue;
        }
        i += 1;
        if (inner === ch) break;
      }
      continue;
    }
    if (ch === "{" && filter[i + 1] === ":") {
      out += " ";
      i += 2;
      while (i < filter.length && filter[i] !== "}") {
        i += 1;
      }
      if (filter[i] === "}") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function extractFilterFieldPaths(filter: string): string[] {
  const stripped = stripFilterLiteralsAndPlaceholders(filter);
  return Array.from(stripped.matchAll(FILTER_PATH_REGEX), (match) => match[1]!);
}

export function extractSortFieldPaths(sort: string): string[] {
  return sort
    .split(",")
    .map((part) => part.trim().replace(/^[+-]/, "").trim())
    .filter((part) => part.length > 0 && part !== "@random");
}

function stripModifiers(path: string): string {
  return path.replace(/(:[A-Za-z_][A-Za-z0-9_]*)+$/, "");
}

function relationCollectionId(field: Record<string, unknown>): string | undefined {
  if (typeof field.collectionId === "string" && field.collectionId.length > 0) {
    return field.collectionId;
  }
  const options = field.options;
  if (options && typeof options === "object" && "collectionId" in options) {
    const nested = (options as { collectionId?: unknown }).collectionId;
    if (typeof nested === "string" && nested.length > 0) {
      return nested;
    }
  }
  return undefined;
}

// PocketBase matches collection names case-insensitively, so the guards must too.
function findCollection(byKey: Map<string, CollectionModel>, key: string): CollectionModel | undefined {
  const lower = key.toLowerCase();
  return byKey.get(key) ?? [...byKey.values()].find((item) => item.name.toLowerCase() === lower);
}

function inspectPath(
  byKey: Map<string, CollectionModel>,
  startCollection: CollectionModel | undefined,
  rawPath: string,
  readonlyMode = false,
): void {
  const cleaned = stripModifiers(rawPath);
  if (!cleaned) return;
  if (!cleaned.includes(".") && !cleaned.startsWith("@") && FILTER_LITERALS.has(cleaned.toLowerCase())) {
    return;
  }

  const parts = cleaned.split(".");
  let current: CollectionModel | undefined = startCollection;
  let index = 0;

  if (parts[0]?.startsWith("@")) {
    if (parts[0] === "@collection") {
      if (parts.length < 3) {
        throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
      }
      const target = parts[1]!.replace(/:.*$/, "");
      current = findCollection(byKey, target);
      if (readonlyMode && (target.toLowerCase() === "_superusers" || current?.name === "_superusers")) {
        throw new Error('Filtering or sorting "_superusers" is not permitted in readonly mode.');
      }
      if (!current) {
        throw new Error(`Cannot resolve collection "${target}" in filter or sort path "${cleaned}".`);
      }
      index = 2;
    } else if (parts[0] === "@request") {
      if (parts.length < 2) {
        throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
      }
      for (const rawSegment of parts.slice(1)) {
        const segment = rawSegment.replace(/:.*$/, "");
        if (isSecretKey(segment)) {
          throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
        }
      }
      return;
    } else if (parts.length === 1 && KNOWN_AT_MACROS.has(parts[0]!)) {
      return;
    } else {
      for (const rawSegment of parts.slice(1)) {
        const segment = rawSegment.replace(/:.*$/, "");
        if (isSecretKey(segment)) {
          throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
        }
      }
      throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
    }
  }

  for (; index < parts.length; index += 1) {
    const segment = parts[index]!.replace(/:.*$/, "");
    if (!segment) continue;
    if (isSecretKey(segment)) {
      throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
    }
    if (!current) {
      throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
    }

    const field = current.fields?.find((item) => item.name === segment);
    if (field) {
      if (field.hidden === true || isSecretKey(field.name)) {
        throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
      }
      if (index < parts.length - 1) {
        if (field.type === "relation") {
          const targetId = relationCollectionId(field);
          const target = targetId ? byKey.get(targetId) : undefined;
          if (!target) {
            throw new Error(`Cannot resolve relation target in filter or sort path "${cleaned}".`);
          }
          current = target;
        } else if (field.type === "json") {
          for (const rawSub of parts.slice(index + 1)) {
            const subSegment = rawSub.replace(/:.*$/, "");
            if (isSecretKey(subSegment)) {
              throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
            }
          }
          return;
        } else {
          throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
        }
      }
      continue;
    }

    const viaMatch = /^(.+)_via_([A-Za-z0-9_]+)$/.exec(segment);
    if (viaMatch) {
      const targetCollection = findCollection(byKey, viaMatch[1]!);
      if (!targetCollection) {
        throw new Error(`Cannot resolve collection "${viaMatch[1]!}" in filter or sort path "${cleaned}".`);
      }
      const viaField = targetCollection.fields?.find((item) => item.name === viaMatch[2]!);
      if (viaField && (viaField.hidden === true || isSecretKey(viaField.name))) {
        throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
      }
      if (!viaField || viaField.type !== "relation" || relationCollectionId(viaField) !== current.id) {
        throw new Error(`Cannot resolve back-relation in filter or sort path "${cleaned}".`);
      }
      current = targetCollection;
      continue;
    }

    if (index === parts.length - 1 && BUILTIN_SAFE_FIELDS.has(segment)) {
      continue;
    }

    throw new Error(`Cannot resolve filter or sort path "${cleaned}".`);
  }
}

/**
 * Rejects filter or sort expressions that reference hidden or secret-named fields,
 * including across dotted relation paths, modifiers, or reversed literals.
 */
export async function assertNoSensitiveFieldReferences(
  client: PocketBaseClient,
  collectionName: string,
  options: { filter?: string; sort?: string },
): Promise<void> {
  const { filter, sort } = options;
  if (!filter && !sort) return;

  const paths: string[] = [];
  if (filter) paths.push(...extractFilterFieldPaths(filter));
  if (sort) paths.push(...extractSortFieldPaths(sort));
  if (paths.length === 0) return;

  let byKey = await client.getCollectionMap();
  if (!findCollection(byKey, collectionName)) {
    client.invalidateCollectionsCache();
    byKey = await client.getCollectionMap();
  }
  const startCollection = findCollection(byKey, collectionName);
  const readonlyMode = client.config.mode === "readonly";
  if (readonlyMode && (collectionName.toLowerCase() === "_superusers" || startCollection?.name === "_superusers")) {
    throw new Error('Filtering or sorting "_superusers" is not permitted in readonly mode.');
  }
  if (!startCollection) {
    throw new Error(`Cannot resolve collection "${collectionName}" for filter or sort inspection.`);
  }

  for (const path of paths) {
    inspectPath(byKey, startCollection, path, readonlyMode);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hiddenFieldsSet(collection: CollectionModel | undefined): Set<string> {
  const hidden = new Set<string>();
  for (const field of collection?.fields ?? []) {
    if (field.hidden === true) hidden.add(field.name);
  }
  return hidden;
}

function resolveExpandedCollection(
  byKey: Map<string, CollectionModel>,
  collection: CollectionModel | undefined,
  expandKey: string,
): CollectionModel | undefined {
  if (collection) {
    const field = collection.fields?.find((item) => item.name === expandKey);
    if (field && field.type === "relation") {
      const targetId = relationCollectionId(field);
      if (targetId) return byKey.get(targetId);
    }
  }
  const viaMatch = /^(.+)_via_([A-Za-z0-9_]+)$/.exec(expandKey);
  if (viaMatch) {
    return findCollection(byKey, viaMatch[1]!);
  }
  return undefined;
}

function stripRecordObject(
  byKey: Map<string, CollectionModel>,
  collection: CollectionModel | undefined,
  record: Record<string, unknown>,
): Record<string, unknown> {
  const hidden = hiddenFieldsSet(collection);
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (hidden.has(key)) continue;
    if (key === "expand" && isPlainRecord(value)) {
      const cleanedExpand: Record<string, unknown> = {};
      for (const [expandKey, expandValue] of Object.entries(value)) {
        if (hidden.has(expandKey)) continue;
        const target = resolveExpandedCollection(byKey, collection, expandKey);
        if (Array.isArray(expandValue)) {
          cleanedExpand[expandKey] = expandValue.map((item) =>
            isPlainRecord(item) ? stripRecordObject(byKey, target, item) : item,
          );
        } else if (isPlainRecord(expandValue)) {
          cleanedExpand[expandKey] = stripRecordObject(byKey, target, expandValue);
        } else {
          cleanedExpand[expandKey] = expandValue;
        }
      }
      cleaned.expand = cleanedExpand;
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

async function collectionMapFor(
  client: PocketBaseClient,
  collectionName: string,
): Promise<Map<string, CollectionModel>> {
  let byKey = await client.getCollectionMap();
  if (!findCollection(byKey, collectionName) && byKey.size > 0) {
    client.invalidateCollectionsCache();
    byKey = await client.getCollectionMap();
  }
  return byKey;
}

/**
 * Strips fields marked `hidden: true` in the PocketBase collection schema from
 * single records, paged list responses, record arrays, and expanded relations.
 */
export async function stripHiddenRecordFields<T>(
  client: PocketBaseClient,
  collectionName: string,
  value: T,
): Promise<T> {
  if (Array.isArray(value)) {
    if (value.length === 0) return value;
    const byKey = await collectionMapFor(client, collectionName);
    const collection = findCollection(byKey, collectionName);
    return value.map((item) =>
      isPlainRecord(item) ? stripRecordObject(byKey, collection, item) : item,
    ) as T;
  }
  if (isPlainRecord(value) && Array.isArray(value.items)) {
    if (value.items.length === 0) return value;
    const byKey = await collectionMapFor(client, collectionName);
    const collection = findCollection(byKey, collectionName);
    return {
      ...value,
      items: value.items.map((item) =>
        isPlainRecord(item) ? stripRecordObject(byKey, collection, item) : item,
      ),
    } as T;
  }
  if (isPlainRecord(value)) {
    const byKey = await collectionMapFor(client, collectionName);
    const collection = findCollection(byKey, collectionName);
    return stripRecordObject(byKey, collection, value) as T;
  }
  return value;
}

/**
 * Strips `hidden: true` fields from PocketBase batch response bodies.
 */
export async function stripHiddenBatchFields<T>(
  client: PocketBaseClient,
  collectionNames: string | string[],
  result: T,
): Promise<T> {
  if (!Array.isArray(result)) return result;
  const firstCollection = Array.isArray(collectionNames) ? collectionNames[0] : collectionNames;
  if (!firstCollection) return result;
  const byKey = await collectionMapFor(client, firstCollection);
  return result.map((entry, index) => {
    if (!isPlainRecord(entry) || !isPlainRecord(entry.body)) return entry;
    const name = Array.isArray(collectionNames) ? collectionNames[index] : collectionNames;
    const collection = name ? findCollection(byKey, name) : undefined;
    return {
      ...entry,
      body: stripRecordObject(byKey, collection, entry.body),
    };
  }) as T;
}
