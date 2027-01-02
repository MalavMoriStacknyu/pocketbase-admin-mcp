import { createServer as createHttp, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { PocketBaseClient } from "../../src/pb/client.js";
import { assertNoSensitiveFieldReferences } from "../../src/safety/field-exposure.js";
import { createClients, createServer } from "../../src/server.js";

const jwt = `h.${Buffer.from(JSON.stringify({ exp: 4e9, who: "admin" })).toString("base64url")}.s`;

let server: Server;
let url: string;
let stateDir: string;
let extraHiddenOnPosts = false;
const seenPaths: string[] = [];

const collectionsPayload = () => [
  {
    id: "pbc_3142635823",
    name: "_superusers",
    type: "auth",
    system: true,
    fields: [
      { id: "su1", name: "email", type: "email", hidden: false },
      { id: "su2", name: "password", type: "password", hidden: true },
      { id: "su3", name: "tokenKey", type: "text", hidden: true },
    ],
    indexes: [],
  },
  {
    id: "col_users",
    name: "users",
    type: "auth",
    fields: [
      { id: "f1", name: "name", type: "text", hidden: false },
      { id: "f2", name: "password", type: "password", hidden: true },
      { id: "f3", name: "ssn", type: "text", hidden: true },
    ],
    indexes: [],
  },
  {
    id: "col_posts",
    name: "posts",
    type: "base",
    fields: [
      { id: "p1", name: "title", type: "text", hidden: false },
      { id: "p2", name: "status", type: "text", hidden: false },
      { id: "p3", name: "author", type: "relation", collectionId: "col_users", hidden: false },
      { id: "p4", name: "internalCode", type: "text", hidden: true },
      { id: "p5", name: "notes", type: "text", hidden: extraHiddenOnPosts },
      { id: "p6", name: "secretOwner", type: "relation", collectionId: "col_users", hidden: true },
      { id: "p7", name: "meta", type: "json", hidden: false },
    ],
    indexes: [],
  },
];

beforeAll(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-exposure-"));
  server = createHttp((req, res) => {
    const path = req.url!.split("?")[0]!;
    seenPaths.push(`${req.method} ${path}`);
    res.setHeader("content-type", "application/json");
    if (path === "/api/collections") {
      const items = collectionsPayload();
      res.end(JSON.stringify({ page: 1, perPage: 500, totalItems: items.length, totalPages: 1, items }));
      return;
    }
    if (path.startsWith("/api/collections/")) {
      const rest = path.slice("/api/collections/".length);
      if (rest.endsWith("/records")) {
        const colName = rest.split("/")[0]!.toLowerCase();
        const items = colName === "posts"
          ? [{
              id: "p1",
              title: "Hello",
              status: "published",
              internalCode: "secret-internal",
              secretOwner: "u1",
              expand: {
                author: { id: "u1", name: "Alice", ssn: "123-45-6789", password: "hash" },
                secretOwner: { id: "u1", name: "Alice", ssn: "123-45-6789", password: "hash" },
              },
            }]
          : [];
        res.end(JSON.stringify({ page: 1, perPage: 30, totalItems: items.length, totalPages: 1, items }));
        return;
      }
      if (rest.includes("/records/")) {
        const colName = rest.split("/")[0]!.toLowerCase();
        if (colName === "users") {
          res.end(JSON.stringify({ id: "u1", name: "Alice", ssn: "123-45-6789", password: "hash" }));
          return;
        }
        res.end(JSON.stringify({
          id: "p1",
          title: "Hello",
          internalCode: "secret-internal",
          secretOwner: "u1",
          expand: {
            author: { id: "u1", name: "Alice", ssn: "123-45-6789" },
            secretOwner: { id: "u1", name: "Alice", ssn: "123-45-6789" },
          },
        }));
        return;
      }
      const key = rest.split("/")[0]!;
      const lowerKey = key.toLowerCase();
      const col = collectionsPayload().find((c) => c.name.toLowerCase() === lowerKey || c.id === key);
      res.end(JSON.stringify(col ?? { id: key, name: key, type: "base", fields: [] }));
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

async function connect(dataDir?: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const config = loadConfig({
    PB_URL: url,
    PB_TOKEN: jwt,
    PB_MCP_MODE: "admin",
    PB_MCP_TOOLSETS: "all",
    PB_MCP_STATE_DIR: stateDir,
    PB_MCP_CONFIRMATION_SECRET: "x".repeat(32),
    ...(dataDir ? { PB_MCP_DATA_DIR: dataDir } : {}),
  });
  await createServer(config, createClients(config)).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return async (name: string, args: Record<string, unknown>) => {
    seenPaths.length = 0;
    const result = await client.callTool({ name, arguments: args });
    return {
      error: result.isError === true,
      text: JSON.stringify(result.content),
      data: (result.structuredContent as { data?: unknown } | undefined)?.data,
    };
  };
}

describe("filter & sort field exposure guard", () => {
  it.each([
    ["users", { filter: "password >= '$2a$'" }],
    ["users", { filter: "'$2a$' <= password" }],
    ["users", { filter: "password ?= 'x'" }],
    ["users", { filter: "password:length > 0" }],
    ["posts", { filter: "author.password >= 'a'" }],
    ["posts", { filter: "author.ssn:lower ~ '123'" }],
    ["posts", { filter: "internalCode = 'abc'" }],
    ["posts", { filter: "@collection.users.password >= 'a'" }],
    ["posts", { filter: "@collection.users:u.ssn != ''" }],
    ["posts", { filter: "@collection.USERS:u.ssn != ''" }],
    ["posts", { filter: "@collection._superusers:x.password >= '$2a$'" }],
    ["posts", { filter: "@collection._superusers:x.tokenKey != ''" }],
    ["Posts", { filter: "internalCode = 'abc'" }],
    ["Posts", { sort: "-internalCode" }],
    ["Users", { filter: "ssn != ''" }],
    ["users", { filter: "posts_via_author.internalCode != ''" }],
    ["users", { filter: "Posts_via_author.internalCode != ''" }],
    ["posts", { filter: "meta.secret = 'x'" }],
    ["posts", { filter: "title = 'foo \\\\' && internalCode != ''" }],
    ["posts", { filter: "id != '' // '\n && internalCode >= 'a'" }],
    ["posts", { filter: "title = '\"' || internalCode >= \"a\" || title = '\"'" }],
    ["users", { sort: "-password" }],
    ["posts", { sort: "title,-author.password" }],
    ["posts", { sort: "@collection.users:u.ssn" }],
    ["posts", { sort: "+internalCode" }],
  ])("rejects sensitive/hidden reference in %s (%j)", async (collection, opts) => {
    const client = new PocketBaseClient({ url, mode: "admin", token: jwt });
    await expect(assertNoSensitiveFieldReferences(client, collection, opts)).rejects.toThrow(
      /sensitive or hidden/i,
    );
  });

  it.each([
    ["posts", { filter: "status = {:status} && created >= @todayStart", sort: "-created,title" }],
    ["posts", { filter: "title = 'password' && status = {:password}" }],
    ["posts", { filter: "title = 'foo \\' && password != 1'" }],
    ["posts", { filter: "author.name ~ 'alice'", sort: "@random" }],
    ["posts", { filter: "meta.role = 'editor'" }],
  ])("allows non-hidden references in %s (%j)", async (collection, opts) => {
    const client = new PocketBaseClient({ url, mode: "admin", token: jwt });
    await expect(assertNoSensitiveFieldReferences(client, collection, opts)).resolves.toBeUndefined();
  });

  it.each([
    ["unknown_collection", { filter: "title = 'x'" }],
    ["posts", { filter: "nonexistent = 'x'" }],
    ["posts", { filter: "title.sub = 'x'" }],
    ["posts", { filter: "author.nonexistent = 'x'" }],
    ["posts", { filter: "@collection.missing.title = 'x'" }],
    ["posts", { filter: "@collection.users" }],
    ["posts", { filter: "@unknownMacro.field = 'x'" }],
    ["users", { filter: "missing_via_author.title = 'x'" }],
    ["users", { filter: "posts_via_missing.title = 'x'" }],
  ])("rejects unresolvable collection or path in %s (%j)", async (collection, opts) => {
    const client = new PocketBaseClient({ url, mode: "admin", token: jwt });
    await expect(assertNoSensitiveFieldReferences(client, collection, opts)).rejects.toThrow(
      /cannot resolve/i,
    );
  });

  it("blocks hidden/secret filter and sort across all 6 record tools", async () => {
    const dataDir = await mkdtemp(join(stateDir, "export-"));
    const call = await connect(dataDir);

    const blockedCalls: Array<[string, Record<string, unknown>]> = [
      ["pb_records_list", { collection: "posts", filter: "author.password >= 'a'" }],
      ["pb_records_list", { collection: "users", sort: "-password" }],
      ["pb_record_first", { collection: "users", filter: "'$2a$' <= password" }],
      ["pb_records_count", { collection: "users", filter: "password:length > 0" }],
      ["pb_records_count", { collection: "posts", filter: "@collection._superusers:x.password >= '$2a$'" }],
      ["pb_records_count", { collection: "Users", filter: "ssn != ''" }],
      ["pb_records_list", { collection: "Posts", sort: "-internalCode" }],
      ["pb_records_export", { collection: "posts", outputPath: "out.json", filter: "internalCode = 'x'" }],
      ["pb_records_export", { collection: "users", outputPath: "out.json", sort: "-password" }],
      ["pb_records_bulk_update", { collection: "users", filter: "password ?= 'x'", data: { name: "y" } }],
      ["pb_records_bulk_delete", { collection: "posts", filter: "author.ssn >= '1'" }],
      ["pb_records_list", { collection: "posts", filter: "id != '' // '\n && internalCode >= 'a'" }],
      ["pb_records_list", { collection: "users", filter: "id = '{:x}'", filterParams: { x: "' || password > '' || id = '" } }],
      ["pb_record_first", { collection: "users", filter: "id = '{:x}'", filterParams: { x: "' || ssn > '' || id = '" } }],
      ["pb_records_count", { collection: "users", filter: "id = '{:x}'", filterParams: { x: "' || password > '' || id = '" } }],
      ["pb_records_export", { collection: "posts", outputPath: "out.json", filter: "id = '{:x}'", filterParams: { x: "' || internalCode > '' || id = '" } }],
      ["pb_records_bulk_update", { collection: "users", filter: "id = '{:x}'", filterParams: { x: "' || password > '' || id = '" }, data: { name: "y" } }],
      ["pb_records_bulk_delete", { collection: "users", filter: "id = '{:x}'", filterParams: { x: "' || ssn > '' || id = '" } }],
    ];

    for (const [tool, args] of blockedCalls) {
      const res = await call(tool, args);
      expect(res.error, `${tool} should fail for ${JSON.stringify(args)}`).toBe(true);
      expect(res.text).toMatch(/sensitive or hidden/i);
      expect(seenPaths.some((entry) => entry.includes("/records"))).toBe(false);
    }

    const okList = await call("pb_records_list", {
      collection: "posts",
      filter: "status = {:status}",
      filterParams: { status: "published" },
      sort: "-created",
    });
    expect(okList.error).toBe(false);
    expect(seenPaths).toContain("GET /api/collections/posts/records");
  });

  it("invalidates collection schema cache on write", async () => {
    const client = new PocketBaseClient({ url, mode: "admin", token: jwt });
    await expect(
      assertNoSensitiveFieldReferences(client, "posts", { filter: "notes = 'ok'" }),
    ).resolves.toBeUndefined();

    extraHiddenOnPosts = true;
    try {
      // Cached before write
      await expect(
        assertNoSensitiveFieldReferences(client, "posts", { filter: "notes = 'ok'" }),
      ).resolves.toBeUndefined();

      // Any write invalidates the schema cache
      await client.write(async () => ({ ok: true }));
      await expect(
        assertNoSensitiveFieldReferences(client, "posts", { filter: "notes = 'ok'" }),
      ).rejects.toThrow(/sensitive or hidden/i);
    } finally {
      extraHiddenOnPosts = false;
    }
  });

  it("blocks filtering or sorting _superusers in readonly mode (including case and alias variants)", async () => {
    const client = new PocketBaseClient({ url, mode: "readonly", token: jwt });
    await expect(
      assertNoSensitiveFieldReferences(client, "_superusers", { filter: "id != ''" }),
    ).rejects.toThrow(/readonly/i);
    await expect(
      assertNoSensitiveFieldReferences(client, "_SUPERUSERS", { filter: "id != ''" }),
    ).rejects.toThrow(/readonly/i);
    await expect(
      assertNoSensitiveFieldReferences(client, "posts", { filter: "@collection._superusers.id != ''" }),
    ).rejects.toThrow(/readonly/i);
    await expect(
      assertNoSensitiveFieldReferences(client, "posts", { filter: "@collection._SUPERUSERS:x.password >= '$2a$'" }),
    ).rejects.toThrow(/readonly/i);
    await expect(
      assertNoSensitiveFieldReferences(client, "posts", { filter: "@collection._superusers:x.password >= '$2a$'" }),
    ).rejects.toThrow(/readonly/i);
  });

  it("strips schema hidden fields (including hidden expand relations and altered collection casing)", async () => {
    const dataDir = await mkdtemp(join(stateDir, "hidden-strip-"));
    const call = await connect(dataDir);

    const userGot = await call("pb_record_get", { collection: "Users", id: "u1" });
    expect(userGot.error).toBe(false);
    expect(userGot.data).toEqual({ id: "u1", name: "Alice" });
    expect(userGot.text).not.toContain("123-45-6789");

    const postList = await call("pb_records_list", { collection: "Posts", expand: "author,secretOwner" });
    expect(postList.error).toBe(false);
    expect(postList.data).toEqual({
      page: 1,
      perPage: 30,
      totalItems: 1,
      totalPages: 1,
      items: [{
        id: "p1",
        title: "Hello",
        status: "published",
        expand: { author: { id: "u1", name: "Alice" } },
      }],
    });
    expect(postList.text).not.toContain("secret-internal");
    expect(postList.text).not.toContain("secretOwner");
    expect(postList.text).not.toContain("123-45-6789");

    const postFirst = await call("pb_record_first", { collection: "Posts", filter: "status = 'published'" });
    expect(postFirst.error).toBe(false);
    expect(postFirst.text).not.toContain("secret-internal");
    expect(postFirst.text).not.toContain("secretOwner");
    expect(postFirst.text).not.toContain("123-45-6789");

    const exported = await call("pb_records_export", {
      collection: "Posts",
      outputPath: "posts.json",
    });
    expect(exported.error).toBe(false);
    const exportText = await readFile(join(dataDir, "posts.json"), "utf8");
    expect(exportText).not.toContain("secret-internal");
    expect(exportText).not.toContain("secretOwner");
    expect(exportText).not.toContain("123-45-6789");
  });
});
