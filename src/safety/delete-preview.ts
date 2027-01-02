import type { CollectionModel } from "pocketbase";
import type { PocketBaseClient } from "../pb/client.js";

export interface DeleteRoot {
  collection: string;
  id: string;
}

export interface DeletePreview {
  affectedRecords: number;
  recordsByCollection: Record<string, number>;
  affectedFileReferences: number;
}

export const MAX_PREVIEW_AFFECTED_RECORDS = 10_000;

// PocketBase rejects filters over 3500 characters, so ids are matched in chunks.
function idFilters(client: PocketBaseClient, expression: string, ids: string[]): string[] {
  const filters: string[] = [];
  let current = "";
  for (const id of ids) {
    const clause = client.pb.filter(expression, { id });
    if (current && current.length + clause.length > 3000) {
      filters.push(current);
      current = "";
    }
    current += current ? ` || ${clause}` : clause;
  }
  if (current) filters.push(current);
  return filters;
}

/** Returns true if any collection defines a cascade-delete relation targeting `collectionId`. */
export function hasCascadeRelation(
  collections: CollectionModel[],
  collectionId: string,
): boolean {
  return collections.some((candidate) =>
    candidate.fields?.some(
      (field) =>
        field.type === "relation" &&
        field.cascadeDelete === true &&
        field.collectionId === collectionId,
    ),
  );
}

/**
 * Walks root records and all transitive `cascadeDelete: true` relations to compute
 * exact per-collection record and file-reference counts.
 */
export async function deletePreview(
  client: PocketBaseClient,
  roots: DeleteRoot[],
  prefetchedCollections?: CollectionModel[],
): Promise<DeletePreview> {
  if (roots.length === 0) {
    return { affectedRecords: 0, recordsByCollection: {}, affectedFileReferences: 0 };
  }
  const collections = prefetchedCollections ?? await client.pb.collections.getFullList();
  const found = new Map<string, { collection: CollectionModel; record: Record<string, unknown> }>();
  // Newly found records whose cascade children have not been looked up yet.
  const pending = new Map<CollectionModel, string[]>();

  async function collect(collection: CollectionModel, expression: string, ids: string[]) {
    for (const filter of idFilters(client, expression, ids)) {
      for (let page = 1, pages = 1; page <= pages; page += 1) {
        const result = await client.pb.collection(collection.name).getList(page, 200, { filter });
        pages = result.totalPages;
        for (const record of result.items) {
          const key = `${collection.id}:${record.id}`;
          if (found.has(key)) continue;
          found.set(key, { collection, record });
          pending.set(collection, [...(pending.get(collection) ?? []), record.id]);
        }
        if (
          result.totalItems > MAX_PREVIEW_AFFECTED_RECORDS ||
          found.size > MAX_PREVIEW_AFFECTED_RECORDS
        ) {
          throw new Error(
            `Delete preview exceeds ${MAX_PREVIEW_AFFECTED_RECORDS} affected records; refusing an incomplete cascade preview.`,
          );
        }
      }
    }
  }

  for (const name of new Set(roots.map((root) => root.collection))) {
    const collection = collections.find((candidate) => candidate.name === name || candidate.id === name);
    if (!collection) {
      throw new Error(`Collection "${name}" was not found while previewing deletes.`);
    }
    const ids = [...new Set(roots.filter((root) => root.collection === name).map((root) => root.id))];
    await collect(collection, "id = {:id}", ids);
    const missing = ids.find((id) => !found.has(`${collection.id}:${id}`));
    if (missing !== undefined) {
      throw new Error(`Record "${missing}" was not found in collection "${collection.name}".`);
    }
  }

  while (pending.size > 0) {
    const [parent, parentIds] = pending.entries().next().value!;
    pending.delete(parent);
    for (const child of collections) {
      for (const field of child.fields) {
        if (field.type !== "relation" || field.cascadeDelete !== true ||
            field.collectionId !== parent.id) {
          continue;
        }
        if (child.name.startsWith("_") && client.config.mode !== "admin") {
          throw new Error(
            `Delete may cascade into system collection "${child.name}", which requires admin mode.`,
          );
        }
        await collect(child, `${field.name} ?= {:id}`, parentIds);
      }
    }
  }

  const recordsByCollection: Record<string, number> = {};
  let affectedFileReferences = 0;
  for (const { collection, record } of found.values()) {
    recordsByCollection[collection.name] = (recordsByCollection[collection.name] ?? 0) + 1;
    for (const field of collection.fields.filter((item) => item.type === "file")) {
      affectedFileReferences += [record[field.name]].flat()
        .filter((item) => typeof item === "string" && item.length > 0).length;
    }
  }
  return {
    affectedRecords: found.size,
    recordsByCollection,
    affectedFileReferences,
  };
}
