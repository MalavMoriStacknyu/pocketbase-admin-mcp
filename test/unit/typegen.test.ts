import { createServer as createHttp, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createClients, createServer } from "../../src/server.js";
import {
  generateGoTypes,
  generateTypeScriptTypes,
  type SchemaCollection,
} from "../../src/util/typegen.js";

const jwt = `h.${Buffer.from(JSON.stringify({ exp: 4e9, who: "admin" })).toString("base64url")}.s`;

const sampleCollections: SchemaCollection[] = [
  {
    id: "_pb_users_auth_",
    name: "users",
    type: "auth",
    fields: [
      { name: "id", type: "text", required: true },
      { name: "password", type: "password", hidden: true },
      { name: "tokenKey", type: "text", hidden: true },
      { name: "email", type: "email", required: true },
      { name: "emailVisibility", type: "bool", required: false },
      { name: "verified", type: "bool", required: false },
      { name: "avatar", type: "file", maxSelect: 1 },
    ],
  },
  {
    id: "col_posts",
    name: "posts",
    type: "base",
    fields: [
      { name: "id", type: "text", required: true },
      { name: "title", type: "text", required: true },
      { name: "body", type: "editor", required: false },
      { name: "views", type: "number", required: false },
      { name: "published", type: "bool", required: false },
      { name: "status", type: "select", values: ["draft", "published"], maxSelect: 1, required: true },
      { name: "tags", type: "select", values: ["go", "ts"], maxSelect: 2, required: false },
      { name: "author", type: "relation", maxSelect: 1, required: true },
      { name: "coauthors", type: "relation", maxSelect: 5, required: false },
      { name: "attachments", type: "file", maxSelect: 3, required: false },
      { name: "location", type: "geoPoint", required: false },
      { name: "meta", type: "json", required: false },
      { name: "created", type: "autodate", required: true },
      { name: "secretCode", type: "text", hidden: true },
    ],
  },
  {
    id: "col_stats",
    name: "post_stats",
    type: "view",
    fields: [
      { name: "id", type: "text", required: true },
      { name: "total", type: "number", required: false },
    ],
  },
];

describe("generateTypeScriptTypes", () => {
  it("generates pocketbase-typegen-compatible TS definitions without enums", () => {
    const out = generateTypeScriptTypes(sampleCollections);

    expect(out).toContain("export const Collections = {");
    expect(out).toContain('Users: "users",');
    expect(out).toContain('Posts: "posts",');
    expect(out).toContain('PostStats: "post_stats",');
    expect(out).not.toMatch(/\bexport enum\b/);

    expect(out).toContain('export type PostsStatusOptions = "draft" | "published";');
    expect(out).toContain('export type PostsTagsOptions = "go" | "ts";');
    expect(out).toContain("export interface PostsRecord {");
    expect(out).toContain("title: string;");
    expect(out).toContain("body?: HTMLString;");
    expect(out).toContain("views?: number;");
    expect(out).toContain("published?: boolean;");
    expect(out).toContain("status: PostsStatusOptions;");
    expect(out).toContain("tags?: PostsTagsOptions[];");
    expect(out).toContain("author: RecordIdString;");
    expect(out).toContain("coauthors?: RecordIdString[];");
    expect(out).toContain("attachments?: string[];");
    expect(out).toContain("location?: GeoPoint;");
    expect(out).toContain("meta?: unknown;");
    expect(out).toContain("created: IsoDateString;");
    expect(out).not.toContain("secretCode");
    expect(out).not.toContain("tokenKey");
    expect(out).not.toContain("password");

    expect(out).toContain("export type UsersResponse<Texpand = unknown> = Required<UsersRecord> & AuthSystemFields<Texpand>;");
    expect(out).toContain("export type PostsResponse<Texpand = unknown> = Required<PostsRecord> & BaseSystemFields<Texpand>;");
    expect(out).toContain("export type PostStatsResponse<Texpand = unknown> = Required<PostStatsRecord> & BaseSystemFields<Texpand>;");
    expect(out).toContain("export interface TypedPocketBase extends PocketBase {");
  });

  it("handles empty collections and colliding PascalCase names", () => {
    expect(generateTypeScriptTypes([])).toContain("export const Collections = {\n} as const;");

    const collided = generateTypeScriptTypes([
      { name: "my_posts", type: "base", fields: [] },
      { name: "my-posts", type: "base", fields: [] },
    ]);
    expect(collided).toContain("MyPostsRecord");
    expect(collided).toContain("MyPosts2Record");
  });
});

describe("generateGoTypes", () => {
  it("generates modern PocketBase Go proxy wrappers, constants, and DTO structs", () => {
    const goSource = generateGoTypes(
      [
        {
          name: "posts",
          type: "base",
          fields: [
            { name: "id", type: "text", required: true },
            { name: "title", type: "text", required: true },
            { name: "count", type: "number", onlyInt: true, required: true },
            { name: "rating", type: "number", onlyInt: false, required: false },
            { name: "published", type: "bool", required: false },
            { name: "status", type: "select", values: ["draft", "published"], maxSelect: 1, required: true },
            { name: "tags", type: "select", values: ["go", "ts"], maxSelect: 2, required: false },
            { name: "location", type: "geoPoint", required: false },
            { name: "meta", type: "json", required: false },
            { name: "created", type: "autodate", required: true },
            { name: "secretCode", type: "text", hidden: true },
          ],
        },
        {
          name: "users",
          type: "auth",
          fields: [
            { name: "id", type: "text", required: true },
            { name: "password", type: "password", hidden: true },
            { name: "tokenKey", type: "text", hidden: true },
            { name: "email", type: "email", required: true },
          ],
        },
      ],
      { packageName: "pbmodels", style: "both" },
    );

    expect(goSource).toContain("// Code generated by pocketbase-mcp; DO NOT EDIT.");
    expect(goSource).toContain("package pbmodels");
    expect(goSource).toContain('"ganigeorgiev.com/pocketbase/pocketbase/core"');
    expect(goSource).toContain('"ganigeorgiev.com/pocketbase/pocketbase/tools/types"');
    expect(goSource).toContain('const CollectionPosts = "posts"');
    expect(goSource).toContain('PostsStatusDraft = "draft"');
    expect(goSource).toContain('PostsStatusPublished = "published"');
    expect(goSource).toContain("type Posts struct {\n\tcore.BaseRecordProxy\n}");
    expect(goSource).toContain("func WrapPosts(record *core.Record) *Posts");
    expect(goSource).toContain("func (r *Posts) Count() int { return r.GetInt(PostsFieldCount) }");
    expect(goSource).toContain("func (r *Posts) Rating() float64 { return r.GetFloat(PostsFieldRating) }");
    expect(goSource).toContain("func (r *Posts) Tags() []string { return r.GetStringSlice(PostsFieldTags) }");
    expect(goSource).toContain("func (r *Posts) Location() types.GeoPoint { return r.GetGeoPoint(PostsFieldLocation) }");
    expect(goSource).toContain("func (r *Posts) Meta() types.JSONRaw {");
    expect(goSource).toContain("func (r *Posts) Created() types.DateTime { return r.GetDateTime(PostsFieldCreated) }");

    expect(goSource).toContain("type PostsDTO struct {");
    expect(goSource).toContain('Title string `json:"title"`');
    expect(goSource).toContain('Rating float64 `json:"rating,omitempty"`');
    expect(goSource).toContain('SecretCode string `json:"-"`');
    expect(goSource).toContain('Password string `json:"-"`');
    expect(goSource).not.toContain("tokenKey");
  });

  it("omits unused Go imports when empty or struct-only with primitives", () => {
    const emptyGo = generateGoTypes([]);
    expect(emptyGo).toContain("package models");
    expect(emptyGo).not.toContain("import ");

    const primitiveStruct = generateGoTypes(
      [{ name: "notes", type: "base", fields: [{ name: "body", type: "text", required: true }] }],
      { style: "struct" },
    );
    expect(primitiveStruct).not.toContain("import ");
    expect(primitiveStruct).toContain("type NotesDTO struct {");
    expect(primitiveStruct).not.toContain("core.BaseRecordProxy");
  });

  it("rejects invalid Go package names", () => {
    expect(() => generateGoTypes([], { packageName: "func" })).toThrow("Invalid Go package name");
    expect(() => generateGoTypes([], { packageName: "BadPkg" })).toThrow("Invalid Go package name");
  });

  it("safely escapes backticks, quotes, and newlines in Go struct tags", () => {
    const goSource = generateGoTypes(
      [{
        name: "weird",
        type: "base",
        fields: [{ name: 'bad`; panic("x")\nfield', type: "text", required: true }],
      }],
      { style: "struct" },
    );
    expect(goSource).not.toContain('`json:"bad');
    expect(goSource).toContain('`json:"id"`');
    expect(goSource).toContain('"json:\\"bad`; panic(\\\\\\"x\\\\\\")\\\\nfield\\""');
  });
});

describe("pb_types_generate MCP tool", () => {
  let server: Server;
  let url: string;
  let stateDir: string;

  beforeAll(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-typegen-"));
    server = createHttp((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/api/collections")) {
        res.end(JSON.stringify({
          page: 1,
          perPage: 500,
          totalItems: sampleCollections.length,
          totalPages: 1,
          items: sampleCollections,
        }));
        return;
      }
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("returns upgraded TypeScript inline and enforces generated-header overwrite guard", async () => {
    const dataDir = await mkdtemp(join(stateDir, "data-"));
    await writeFile(join(dataDir, "manual.ts"), "// custom user types");

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const config = loadConfig({
      PB_URL: url,
      PB_TOKEN: jwt,
      PB_MCP_MODE: "readonly",
      PB_MCP_TOOLSETS: "dev",
      PB_MCP_DATA_DIR: dataDir,
      PB_MCP_STATE_DIR: stateDir,
    });
    await createServer(config, createClients(config)).connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);

    const inline = await client.callTool({ name: "pb_types_generate", arguments: {} });
    expect(inline.isError).not.toBe(true);
    const inlineData = (inline.structuredContent as { data: { filename: string; source: string } }).data;
    expect(inlineData.filename).toBe("pocketbase-types.ts");
    expect(inlineData.source).toContain("TypedPocketBase");

    expect((await client.callTool({
      name: "pb_types_generate",
      arguments: { outputPath: "pocketbase-types.ts" },
    })).isError).not.toBe(true);
    expect((await client.callTool({
      name: "pb_types_generate",
      arguments: { outputPath: "pocketbase-types.ts" },
    })).isError).not.toBe(true);

    expect((await client.callTool({
      name: "pb_types_generate",
      arguments: { outputPath: "manual.ts" },
    })).isError).toBe(true);
    expect(await readFile(join(dataDir, "manual.ts"), "utf8")).toBe("// custom user types");

    const goInline = await client.callTool({
      name: "pb_types_generate",
      arguments: { language: "go", packageName: "appmodels", goStyle: "both" },
    });
    expect(goInline.isError).not.toBe(true);
    const goData = (goInline.structuredContent as { data: { filename: string; language: string; source: string } }).data;
    expect(goData.filename).toBe("pocketbase_types.go");
    expect(goData.language).toBe("go");
    expect(goData.source).toContain("package appmodels");
    expect(goData.source).toContain("core.BaseRecordProxy");
    expect(goData.source).toContain("type PostsDTO struct");

    // Re-writing Go output to the same path succeeds via the generated Go header.
    expect((await client.callTool({
      name: "pb_types_generate",
      arguments: { language: "go", outputPath: "models/pocketbase_types.go" },
    })).isError).not.toBe(true);
    expect((await client.callTool({
      name: "pb_types_generate",
      arguments: { language: "go", outputPath: "models/pocketbase_types.go", goStyle: "struct" },
    })).isError).not.toBe(true);
  });
});
