import { describe, expect, it } from "vitest";
import {
  diffCollections,
  mergeCollectionFields,
  schemaBackupBasename,
} from "../../src/tools/schema-writes.js";

describe("M3 schema helpers", () => {
  it("reports create, delete, and changed collections", () => {
    expect(diffCollections(
      [
        { name: "posts", fields: [{ name: "title", type: "text" }] },
        { name: "removed", fields: [] },
      ],
      [
        { name: "posts", fields: [{ name: "title", type: "editor" }] },
        { name: "added", fields: [] },
      ],
    )).toEqual({
      create: ["added"],
      delete: ["removed"],
      change: ["posts"],
    });
  });

  it("preserves existing field IDs and drops fields left out of a replacement", () => {
    const existing = [
      { id: "field-1", name: "title", type: "text" },
      { id: "field-2", name: "legacy", type: "text" },
    ];
    const replacement = [
      { id: "field-1", name: "heading", type: "text" },
    ];

    expect(mergeCollectionFields(existing, replacement)).toEqual([
      { id: "field-1", name: "heading", type: "text" },
    ]);
  });

  it("adds a field with no supplied ID and preserves existing field metadata", () => {
    const existing = [
      { id: "field-1", name: "title", type: "text", required: true },
    ];
    expect(mergeCollectionFields(existing, [
      { id: "field-1", name: "title", type: "text", required: false },
      { name: "slug", type: "text" },
    ])).toEqual([
      { id: "field-1", name: "title", type: "text", required: false },
      { name: "slug", type: "text" },
    ]);
  });

  it("creates PocketBase-valid automatic backup names", () => {
    expect(schemaBackupBasename(1767000000000)).toMatch(/^[a-z0-9_-]+\.zip$/);
  });
});
