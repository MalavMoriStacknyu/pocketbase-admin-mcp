import { createServer as createHttp, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { PocketBaseClient } from "../../src/pb/client.js";
import { createClients, createServer } from "../../src/server.js";
import { writeContents } from "../../src/util/paths.js";

const jwt = (who: string) =>
  `h.${Buffer.from(JSON.stringify({ exp: 4e9, who })).toString("base64url")}.s`;

// Fake PocketBase that records who sent each request.
let pocketBase: Server;
let url: string;
let stateDir: string;
const seen: string[] = [];

beforeAll(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-fix-"));
  pocketBase = createHttp((request, response) => {
    const path = request.url!.split("?")[0]!;
    const who = request.headers.authorization === jwt("admin") ? "admin"
      : request.headers.authorization === jwt("user") ? "user" : "guest";
    seen.push(`${request.method} ${path} ${who}`);
    if (path === "/api/backups") return; // never answers
    const name = path.split("/")[3]!;
    const body = path.endsWith("_superusers/auth-with-password") ? { token: jwt("admin"), record: {} }
      : path.endsWith("auth-with-otp") || path.includes("/impersonate/") ? { token: jwt("user"), record: {} }
      : path === "/api/files/token" ? { token: "superuser-file-token" }
      : path.endsWith("/meta/scaffolds") ? { base: { listRule: null, fields: [] } }
      : path.includes("/records") ? { id: "r1", collectionId: name, collectionName: name, items: [], totalItems: 0 }
      : name === "files_col" ? {
          id: "files_col",
          name: "files_col",
          type: "base",
          fields: [{ name: "attachment", type: "file", maxSelect: 1 }],
          indexes: [],
          listRule: null,
        }
      : { id: name, name, type: name === "users" ? "auth" : "base", fields: [], indexes: [], listRule: null };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => pocketBase.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(pocketBase.address() as { port: number }).port}`;
});

afterAll(async () => {
  pocketBase.closeAllConnections();
  pocketBase.close();
  await rm(stateDir, { recursive: true, force: true });
});

async function connect(
  env: Record<string, string> = { PB_TOKEN: jwt("admin") },
  shared?: ReturnType<typeof createClients>,
) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const config = loadConfig({
    PB_URL: url,
    PB_MCP_MODE: "admin",
    PB_MCP_TOOLSETS: "all",
    PB_MCP_STATE_DIR: stateDir,
    PB_MCP_CONFIRMATION_SECRET: "x".repeat(32),
    ...env,
  });
  await createServer(config, shared ?? createClients(config)).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    seen.length = 0;
    const result = await client.callTool({ name, arguments: args });
    const data = (result.structuredContent as { data?: any } | undefined)?.data;
    return { error: result.isError === true, data, text: JSON.stringify(result.content) };
  };
  return Object.assign(call, { listTools: () => client.listTools() });
}

describe("audit regressions", () => {
  it("keeps the superuser login after an OTP login", async () => {
    const call = await connect();
    const args = { collection: "users", otpId: "o", password: "1" };
    const preview = await call("pb_user_auth_otp", args);
    await call("pb_user_auth_otp", { ...args, confirm_token: preview.data.confirm_token });
    await call("pb_records_list", { collection: "posts" });
    expect(seen).toEqual(["GET /api/collections/posts/records admin"]);
  });

  it("logs in with a password before a schema tool's first request", async () => {
    const call = await connect({ PB_EMAIL: "a@b.co", PB_PASSWORD: "p" });
    const result = await call("pb_index_add", { collection: "posts", index: "CREATE INDEX i ON posts (id)" });
    expect(result.error).toBe(false);
    expect(seen[0]).toContain("auth-with-password");
    expect(seen.slice(1).every((line) => line.endsWith("admin"))).toBe(true);
  });

  it("tests a normal record as a guest or as another auth record", async () => {
    const call = await connect();
    const args = { collection: "posts", action: "view", recordId: "r1" };
    expect((await call("pb_rules_test", args)).data.allowed).toBe(true);
    expect(seen).toContain("GET /api/collections/posts/records/r1 guest");
    await call("pb_rules_test", { ...args, asUser: { collection: "users", id: "u1" } });
    expect(seen).toContain("GET /api/collections/posts/records/r1 user");
  });

  it("reports a timed-out write as a timeout, and lets writes run longer than reads", async () => {
    const client = new PocketBaseClient({ url, mode: "admin" }, 30_000, 50);
    await expect(client.write(() => client.pb.backups.create("a.zip"))).rejects.toThrow("timed out");
  });

  it.each([
    ["pb_collection_create", { name: "open", data: { listRule: "" } }],
    ["pb_collection_update", { collection: "posts", data: { listRule: "" } }],
    ["pb_schema_import", { collections: [{ name: "posts", listRule: "" }], dry_run: false }],
  ])("%s asks before opening a rule to everyone", async (tool, args) => {
    const call = await connect();
    const result = await call(tool, args);
    expect(result.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => !line.startsWith("GET"))).toBe(false);
  });

  it("applies an instance deny list to both sides of a schema diff", async () => {
    const config = join(stateDir, "instances.json");
    await (await import("node:fs/promises")).writeFile(config, JSON.stringify({
      instances: { production: { url, token: jwt("admin"), denyTools: ["pb_schema_diff"] } },
    }));
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_CONFIG: config });
    for (const args of [{ targetInstance: "production" }, { sourceInstance: "production" }]) {
      expect((await call("pb_schema_diff", args)).text).toContain("blocked");
    }
  });

  it("logs in once when servers share clients, as HTTP requests do", async () => {
    const env = { PB_EMAIL: "a@b.co", PB_PASSWORD: "p" };
    const shared = createClients(loadConfig({ PB_URL: url, ...env }));
    await (await connect(env, shared))("pb_records_list", { collection: "posts" });
    await (await connect(env, shared))("pb_records_list", { collection: "posts" });
    expect(seen.filter((line) => line.includes("auth-with-password"))).toEqual([]);
  });

  it("regenerates its own type file but never another file", async () => {
    const { mkdir, readFile, writeFile } = await import("node:fs/promises");
    const data = join(stateDir, "data");
    await mkdir(data);
    await writeFile(join(data, "mine.ts"), "keep");
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_DATA_DIR: data });
    expect((await call("pb_types_generate", { outputPath: "types.ts" })).error).toBe(false);
    expect((await call("pb_types_generate", { outputPath: "types.ts" })).error).toBe(false);
    expect((await call("pb_types_generate", { outputPath: "mine.ts" })).error).toBe(true);
    expect(await readFile(join(data, "mine.ts"), "utf8")).toBe("keep");
  });

  it("puts the impersonation token in the text reply", async () => {
    const call = await connect();
    const args = { collection: "users", id: "u1" };
    const preview = await call("pb_user_impersonate", args);
    const result = await call("pb_user_impersonate", { ...args, confirm_token: preview.data.confirm_token });
    expect(result.text).toContain(jwt("user"));
  });

  it("keeps the old file when a streamed overwrite fails", async () => {
    const { readdir, readFile, writeFile } = await import("node:fs/promises");
    const path = join(stateDir, "backup.zip");
    await writeFile(path, "old");
    async function* broken() {
      yield new Uint8Array([1]);
      throw new Error("connection lost");
    }
    await expect(writeContents(path, broken(), true)).rejects.toThrow("connection lost");
    expect(await readFile(path, "utf8")).toBe("old");
    expect((await readdir(stateDir)).filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("does not leave active autoAuthRefresh timers on PocketBaseClient or throwaway clients", async () => {
    const activeLongTimers = new Set<ReturnType<typeof setTimeout>>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, delay, ...args);
      if (typeof delay === "number" && delay > 60_000) {
        activeLongTimers.add(handle);
      }
      return handle;
    }) as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
      handle?: ReturnType<typeof setTimeout>,
    ) => {
      if (handle !== undefined) activeLongTimers.delete(handle);
      return realClearTimeout(handle);
    }) as typeof clearTimeout);

    try {
      const client = new PocketBaseClient({
        url,
        mode: "admin",
        email: "a@b.co",
        password: "p",
      });
      await client.ensureAuthentication();
      expect(activeLongTimers.size).toBe(0);

      const call = await connect();
      const otpArgs = { collection: "users", otpId: "o", password: "1" };
      const preview = await call("pb_user_auth_otp", otpArgs);
      await call("pb_user_auth_otp", { ...otpArgs, confirm_token: preview.data.confirm_token });
      expect(activeLongTimers.size).toBe(0);

      await call("pb_rules_test", { collection: "posts", action: "view", recordId: "r1" });
      await call("pb_rules_test", {
        collection: "posts",
        action: "view",
        recordId: "r1",
        asUser: { collection: "users", id: "u1" },
      });
      expect(activeLongTimers.size).toBe(0);
    } finally {
      for (const handle of activeLongTimers) realClearTimeout(handle);
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it("blocks reserved PocketBase directories across file read/write tools in all modes", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const dataDir = await mkdtemp(join(stateDir, "reserved-"));
    await mkdir(join(dataDir, "pb_hooks"), { recursive: true });
    await mkdir(join(dataDir, "pb_migrations"), { recursive: true });
    await mkdir(join(dataDir, "pb_data"), { recursive: true });
    await mkdir(join(dataDir, "uploads"), { recursive: true });
    await writeFile(join(dataDir, "pb_hooks", "secret.pb.js"), "// hook");
    await writeFile(join(dataDir, "pb_migrations", "1_init.js"), "// mig");
    await writeFile(join(dataDir, "pb_data", "data.db"), "sqlite");
    await writeFile(join(dataDir, "uploads", "ok.txt"), "hello");

    const reservedPaths = [
      "pb_hooks/evil.txt",
      "PB_HOOKS/evil.txt",
      "pb_migrations/evil.txt",
      "pb_data/evil.txt",
    ];
    const existingReservedSources = [
      "pb_hooks/secret.pb.js",
      "PB_HOOKS/secret.pb.js",
      "pb_migrations/1_init.js",
      "pb_data/data.db",
    ];

    for (const mode of ["readonly", "write", "admin"] as const) {
      const call = await connect({
        PB_TOKEN: jwt("admin"),
        PB_MCP_MODE: mode,
        PB_MCP_DATA_DIR: dataDir,
      });

      for (const target of reservedPaths) {
        const dl = await call("pb_file_download", {
          collection: "files_col",
          id: "r1",
          filename: "a.txt",
          destinationPath: target,
        });
        expect(dl.error).toBe(true);
        expect(dl.text).toMatch(/reserved/i);

        const exp = await call("pb_records_export", {
          collection: "posts",
          outputPath: target,
        });
        expect(exp.error).toBe(true);
        expect(exp.text).toMatch(/reserved/i);

        const types = await call("pb_types_generate", { outputPath: target });
        expect(types.error).toBe(true);
        expect(types.text).toMatch(/reserved/i);

        if (mode === "admin") {
          const bdl = await call("pb_backup_download", {
            key: "backup.zip",
            destinationPath: target,
          });
          expect(bdl.error).toBe(true);
          expect(bdl.text).toMatch(/reserved/i);
        }
      }

      expect((await call("pb_file_download", {
        collection: "files_col",
        id: "r1",
        filename: "a.txt",
        destinationPath: `downloads/${mode}-a.txt`,
      })).error).toBe(false);

      expect((await call("pb_records_export", {
        collection: "posts",
        outputPath: `exports/${mode}-posts.json`,
      })).error).toBe(false);

      expect((await call("pb_types_generate", {
        outputPath: `types/${mode}-types.ts`,
      })).error).toBe(false);

      if (mode === "admin") {
        expect((await call("pb_backup_download", {
          key: "backup.zip",
          destinationPath: "backups/ok.zip",
        })).error).toBe(false);
      }

      if (mode !== "readonly") {
        for (const sourcePath of existingReservedSources) {
          const up = await call("pb_file_upload", {
            collection: "files_col",
            id: "r1",
            field: "attachment",
            sourcePath,
          });
          expect(up.error).toBe(true);
          expect(up.text).toMatch(/reserved/i);
        }

        expect((await call("pb_file_upload", {
          collection: "files_col",
          id: "r1",
          field: "attachment",
          sourcePath: "uploads/ok.txt",
        })).error).toBe(false);
      }
    }
  });

  it("marks all filesystem-writing tools as non-readonly in MCP annotations", async () => {
    const call = await connect();
    const { tools } = await call.listTools();
    const fsWriteTools = [
      "pb_file_download",
      "pb_backup_download",
      "pb_records_export",
      "pb_types_generate",
      "pb_migration_create",
      "pb_hook_scaffold",
    ];
    for (const toolName of fsWriteTools) {
      const tool = tools.find((item) => item.name === toolName);
      expect(tool, `${toolName} should be registered`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, `${toolName} must not have readOnlyHint: true`).toBe(false);
    }
  });

  it("never mints or returns a files.getToken() token from pb_file_url", async () => {
    for (const mode of ["readonly", "write", "admin"] as const) {
      const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_MODE: mode });
      const res = await call("pb_file_url", {
        collection: "files_col",
        id: "r1",
        filename: "secret.txt",
        protected: true,
      });
      expect(res.error).toBe(false);
      expect(res.data.protected).toBe(false);
      expect(res.data.url).toContain("/api/files/files_col/r1/secret.txt");
      expect(res.data.url).not.toContain("token=");
      expect(res.text).not.toContain("superuser-file-token");
      expect(seen.some((line) => line.includes("/api/files/token"))).toBe(false);
    }
  });
});
