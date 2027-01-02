import type { CollectionModel } from "pocketbase";
import type { PocketBaseClient } from "../pb/client.js";
import { isSecretKey } from "../util/output.js";

const FILTER_LITERALS = new Set(["true", "false", "null"]);
const FILTER_PATH_REGEX =
  /(?<![A-Za-z0-9_.])(@?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?::[A-Za-z_][A-Za-z0-9_]*)*)/g;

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
    if (parts[0] === "@collection" && parts.length >= 3) {
      current = byKey.get(parts[1]!);
      if (readonlyMode && (parts[1] === "_superusers" || current?.name === "_superusers")) {
        throw new Error('Filtering or sorting "_superusers" is not permitted in readonly mode.');
      }
      index = 2;
    } else {
      for (const rawSegment of parts.slice(1)) {
        const segment = rawSegment.replace(/:.*$/, "");
        if (isSecretKey(segment)) {
          throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
        }
      }
      return;
    }
  }

  for (; index < parts.length; index += 1) {
    const segment = parts[index]!.replace(/:.*$/, "");
    if (!segment) continue;
    if (isSecretKey(segment)) {
      throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
    }
    if (!current) continue;

    const field = current.fields?.find((item) => item.name === segment);
    if (field) {
      if (field.hidden === true || isSecretKey(field.name)) {
        throw new Error(`Filter or sort cannot reference sensitive or hidden field "${cleaned}".`);
      }
      if (index < parts.length - 1) {
        if (field.type === "relation") {
          const targetId = relationCollectionId(field);
          current = targetId ? byKey.get(targetId) : undefined;
        } else {
          current = undefined;
        }
      }
      continue;
    }

    const viaMatch = /^(.+)_via_([A-Za-z0-9_]+)$/.exec(segment);
    if (viaMatch && index < parts.length - 1) {
      current = byKey.get(viaMatch[1]!);
      continue;
    }

    current = undefined;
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
  if (!byKey.has(collectionName)) {
    client.invalidateCollectionsCache();
    byKey = await client.getCollectionMap();
  }
  const startCollection = byKey.get(collectionName);
  const readonlyMode = client.config.mode === "readonly";
  if (readonlyMode && (collectionName === "_superusers" || startCollection?.name === "_superusers")) {
    throw new Error('Filtering or sorting "_superusers" is not permitted in readonly mode.');
  }

  for (const path of paths) {
    inspectPath(byKey, startCollection, path, readonlyMode);
  }
}
