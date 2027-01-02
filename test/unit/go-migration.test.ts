import { createServer as createHttp, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createClients, createServer } from "../../src/server.js";
import { generateGoMigration } from "../../src/util/go-migration.js";
import type { SchemaCollection } from "../../src/util/typegen.js";

const jwt = `h.${Buffer.from(JSON.stringify({ exp: 4e9, who: "admin" })).toString("base64url")}.s`;

const basePost: SchemaCollection = {
  id: "col_posts",
  name: "posts",
  type: "base",
  system: false,
  fields: [
    { id: "f1", name: "id", type: "text", required: true },
    { id: "f2", name: "title", type: "text", required: true },
    { id: "f3", name: "author", type: "relation", collectionId: "_pb_users_auth_", maxSelect: 1 },
  ],
  indexes: ["CREATE INDEX idx_posts_title ON posts (title)"],
  listRule: "",
  viewRule: "@request.auth.id != ''",
  createRule: "@request.auth.id != ''",
  updateRule: "@request.auth.id = author",
  deleteRule: null,
};

const authUsers: SchemaCollection = {
  id: "_pb_users_auth_",
  name: "users",
  type: "auth",
  system: false,
  fields: [{ id: "u1", name: "id", type: "text", required: true }],
  indexes: [],
};

const viewStats: SchemaCollection = {
  id: "col_stats",
  name: "post_stats",
  type: "view",
  system: false,
  viewQuery: "SELECT id, title FROM posts WHERE `title` != ''",
  fields: [{ id: "v1", name: "id", type: "text", required: true }],
};

describe("generateGoMigration", () => {
  it("generates single-collection migrations for base, auth, and view collections with backtick escaping", () => {
    const baseGo = generateGoMigration([basePost], { singleCollection: true });
    expect(baseGo).toContain('"ganigeorgiev.com/pocketbase/pocketbase/core"');
    expect(baseGo).toContain('m "ganigeorgiev.com/pocketbase/pocketbase/migrations"');
    expect(baseGo).toContain("package migrations");
    expect(baseGo).toContain("core.NewBaseCollection(\"posts\")");
    expect(baseGo).toContain("collection.UnmarshalJSON(jsonData)");
    expect(baseGo).toContain("app.Save(collection)");
    expect(baseGo).toContain("app.Delete(collection)");
    expect(baseGo).toContain("idx_posts_title");
    expect(baseGo).toContain("_pb_users_auth_");
    expect(baseGo).not.toContain('"encoding/json"');

    const authGo = generateGoMigration([authUsers], { singleCollection: true });
    expect(authGo).toContain('core.NewAuthCollection("users")');

    const viewGo = generateGoMigration([viewStats], { singleCollection: true });
    expect(viewGo).toContain('core.NewViewCollection("post_stats")');
    expect(viewGo).toContain('` + "`" + `title` + "`" + `');
  });

  it("generates multi-collection ImportCollections snapshot and empty stub cleanly", () => {
    const multiGo = generateGoMigration([basePost, authUsers, viewStats], {
      packageName: "appmigrations",
    });
    expect(multiGo).toContain("package appmigrations");
    expect(multiGo).not.toContain('"encoding/json"');
    expect(multiGo).toContain("app.ImportCollectionsByMarshaledJSON(jsonData, false)");

    const emptyGo = generateGoMigration([]);
    expect(emptyGo).toContain("return nil");
    expect(emptyGo).not.toContain('"encoding/json"');
  });
});

describe("pb_go_migration_generate MCP tool", () => {
  let server: Server;
  let url: string;
  let stateDir: string;

  const allCollections: SchemaCollection[] = [
    { id: "pbc_su", name: "_superusers", type: "auth", system: true, fields: [] },
    basePost,
    authUsers,
    viewStats,
  ];

  beforeAll(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-gomig-"));
    server = createHttp((req, res) => {
      const path = (req.url ?? "").split("?")[0]!;
      res.setHeader("content-type", "application/json");
      if (path === "/api/collections") {
        res.end(JSON.stringify({
          page: 1,
          perPage: 500,
          totalItems: allCollections.length,
          totalPages: 1,
          items: allCollections,
        }));
        return;
      }
      if (path.startsWith("/api/collections/")) {
        const key = path.slice("/api/collections/".length);
        const found = allCollections.find((item) => item.name === key || item.id === key);
        res.end(JSON.stringify(found ?? {}));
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

  it("excludes system collections by default, enforces PB_MCP_DATA_DIR & reserved-dir safety, and protects manual files", async () => {
    const dataDir = await mkdtemp(join(stateDir, "data-"));
    await writeFile(join(dataDir, "manual.go"), "// keep me");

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

    const inlineAll = await client.callTool({ name: "pb_go_migration_generate", arguments: {} });
    expect(inlineAll.isError).not.toBe(true);
    const allData = (inlineAll.structuredContent as { data: { collectionCount: number; source: string } }).data;
    expect(allData.collectionCount).toBe(3);
    expect(allData.source).not.toContain("_superusers");
    expect(allData.source).toContain("ImportCollectionsByMarshaledJSON");

    const inlineSingle = await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { collection: "posts" },
    });
    expect(inlineSingle.isError).not.toBe(true);
    expect((inlineSingle.structuredContent as { data: { source: string } }).data.source).toContain(
      'core.NewBaseCollection("posts")',
    );

    // Reserved directories and outside paths are blocked.
    expect((await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { outputPath: "pb_migrations/1_posts.go" },
    })).isError).toBe(true);
    expect((await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { outputPath: "../escape.go" },
    })).isError).toBe(true);

    // Manual file is protected; generated file can be written and overwritten.
    expect((await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { outputPath: "manual.go" },
    })).isError).toBe(true);
    expect(await readFile(join(dataDir, "manual.go"), "utf8")).toBe("// keep me");

    expect((await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { outputPath: "go_migrations/1_init.go" },
    })).isError).not.toBe(true);
    expect((await client.callTool({
      name: "pb_go_migration_generate",
      arguments: { outputPath: "go_migrations/1_init.go" },
    })).isError).not.toBe(true);
  });

  it("redacts unexpected secret-named properties before embedding schemas in Go migrations", async () => {
    const secretServer = createHttp((req, res) => {
      const path = (req.url ?? "").split("?")[0]!;
      res.setHeader("content-type", "application/json");
      if (path === "/api/collections/users" || path === "/api/collections") {
        const col = {
          ...authUsers,
          authToken: { duration: 604800, secret: "super-secret-signing-key" },
        };
        res.end(JSON.stringify(
          path === "/api/collections"
            ? { page: 1, perPage: 500, totalItems: 1, totalPages: 1, items: [col] }
            : col,
        ));
        return;
      }
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => secretServer.listen(0, "127.0.0.1", resolve));
    const secretUrl = `http://127.0.0.1:${(secretServer.address() as { port: number }).port}`;
    const dataDir = await mkdtemp(join(stateDir, "secret-data-"));
    try {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const config = loadConfig({
        PB_URL: secretUrl,
        PB_TOKEN: jwt,
        PB_MCP_MODE: "readonly",
        PB_MCP_TOOLSETS: "dev",
        PB_MCP_DATA_DIR: dataDir,
        PB_MCP_STATE_DIR: stateDir,
      });
      await createServer(config, createClients(config)).connect(serverSide);
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(clientSide);

      const inline = await client.callTool({
        name: "pb_go_migration_generate",
        arguments: { collection: "users" },
      });
      expect(inline.isError).not.toBe(true);
      const source = (inline.structuredContent as { data: { source: string } }).data.source;
      expect(source).not.toContain("super-secret-signing-key");
      expect(source).toContain("[REDACTED]");

      const written = await client.callTool({
        name: "pb_go_migration_generate",
        arguments: { outputPath: "go_migrations/2_users.go" },
      });
      expect(written.isError).not.toBe(true);
      const fileText = await readFile(join(dataDir, "go_migrations/2_users.go"), "utf8");
      expect(fileText).not.toContain("super-secret-signing-key");
      expect(fileText).toContain("[REDACTED]");
    } finally {
      secretServer.closeAllConnections();
      secretServer.close();
    }
  });
});
