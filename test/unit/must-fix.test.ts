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
let failEmailChange = false;
let mockCollections: Array<Record<string, unknown>> = [];
const seen: string[] = [];

beforeAll(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-fix-"));
  pocketBase = createHttp((request, response) => {
    const path = request.url!.split("?")[0]!;
    const who = request.headers.authorization === jwt("admin") ? "admin"
      : request.headers.authorization === jwt("user") ? "user" : "guest";
    seen.push(`${request.method} ${path} ${who}`);
    if (path === "/api/backups") return; // never answers
    if (path === "/api/backups/redirect-local.zip") {
      response.statusCode = 302;
      response.setHeader("location", "http://127.0.0.1:9999/secret.zip");
      response.end();
      return;
    }
    if (path.startsWith("/api/files/") && path.endsWith("/redirect-meta.txt")) {
      response.statusCode = 302;
      response.setHeader("location", "http://169.254.169.254/latest/meta-data/");
      response.end();
      return;
    }
    if (path.startsWith("/api/files/") && path.endsWith("/redirect-same.txt")) {
      response.statusCode = 302;
      response.setHeader("location", "/api/files/files_col/r1/a.txt");
      response.end();
      return;
    }
    if (path.startsWith("/api/files/") && path.endsWith("/oversized.txt")) {
      response.setHeader("content-type", "text/plain");
      response.setHeader("content-length", String(1024));
      response.end("x".repeat(1024));
      return;
    }
    if (failEmailChange && path.endsWith("/request-email-change")) {
      response.statusCode = 400;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ status: 400, message: "email change rejected" }));
      return;
    }
    const name = path.split("/")[3]!;
    const body = path.endsWith("_superusers/auth-with-password") ? { token: jwt("admin"), record: {} }
      : path.endsWith("/request-otp") ? { otpId: "otp_123456789" }
      : path.endsWith("auth-with-otp") || path.includes("/impersonate/") ? { token: jwt("user"), record: {} }
      : path === "/api/files/token" ? { token: "superuser-file-token" }
      : path === "/api/settings" ? { batch: { enabled: true, maxRequests: 50 } }
      : path === "/api/settings/apple/generate-client-secret" ? { secret: "apple-jwt-secret" }
      : path === "/api/batch" ? []
      : path === "/api/collections" ? {
          page: 1,
          perPage: 500,
          totalItems: mockCollections.length,
          totalPages: 1,
          items: mockCollections,
        }
      : path.endsWith("/meta/scaffolds") ? { base: { listRule: null, fields: [] }, view: { listRule: null, fields: [], viewQuery: "" } }
      : path.endsWith("/meta/dry-run-view") ? { fields: [], sample: [] }
      : path.includes("/records") ? { id: "r1", collectionId: name, collectionName: name, items: [], totalItems: 0 }
      : name === "files_col" ? {
          id: "files_col",
          name: "files_col",
          type: "base",
          fields: [{ name: "attachment", type: "file", maxSelect: 1 }],
          indexes: [],
          listRule: null,
        }
      : name === "_superusers" || name === "pbc_3142635823" ? {
          id: "pbc_3142635823",
          name: "_superusers",
          type: "auth",
          system: true,
          fields: [],
          indexes: [],
          listRule: null,
        }
      : name === "secret_col" ? {
          id: "secret_col",
          name: "secret_col",
          type: "base",
          fields: [
            { id: "sf1", name: "ssn", type: "text", hidden: true },
            { id: "sf2", name: "tags", type: "select", maxSelect: 3, values: ["a", "b", "c"], hidden: false },
          ],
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
  return Object.assign(call, {
    listTools: () => client.listTools(),
    readResource: (uri: string) => client.readResource({ uri }),
  });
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
    ["pb_collection_create", { name: "guest_only", data: { listRule: "@request.auth.id = ''" } }],
    ["pb_collection_create", { name: "or_bypass", data: { listRule: "@request.auth.id != '' || title != 'zz'" } }],
    ["pb_collection_update", { collection: "posts", data: { listRule: "" } }],
    ["pb_collection_update", { collection: "posts", data: { listRule: "@request.auth.id != ''" } }],
    ["pb_schema_import", { collections: [{ name: "posts", listRule: "" }], dry_run: false }],
    ["pb_schema_import", { collections: [{ name: "posts", listRule: "@request.auth.id != ''" }], dry_run: false }],
  ])("%s asks before changing or opening rules", async (tool, args) => {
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

    const reservedPaths = [
      "pb_hooks/evil.txt",
      "PB_HOOKS/evil.txt",
      "pb_migrations/evil.txt",
      "pb_data/evil.txt",
      "backend/pb_hooks/evil.pb.js",
      "backend/pb_migrations/1.js",
      "backend/pb_data/evil.db",
    ];
    const existingReservedSources = [
      "pb_hooks/secret.pb.js",
      "PB_HOOKS/secret.pb.js",
      "pb_migrations/1_init.js",
      "pb_data/data.db",
      "backend/pb_hooks/nested.pb.js",
      "backend/pb_data/data.db",
    ];

    for (const mode of ["readonly", "write", "admin"] as const) {
      const dataDir = await mkdtemp(join(stateDir, `reserved-${mode}-`));
      const call = await connect({
        PB_TOKEN: jwt("admin"),
        PB_MCP_MODE: mode,
        PB_MCP_DATA_DIR: dataDir,
      });

      await mkdir(join(dataDir, "pb_hooks"), { recursive: true });
      await mkdir(join(dataDir, "pb_migrations"), { recursive: true });
      await mkdir(join(dataDir, "pb_data"), { recursive: true });
      await mkdir(join(dataDir, "backend", "pb_hooks"), { recursive: true });
      await mkdir(join(dataDir, "backend", "pb_data"), { recursive: true });
      await mkdir(join(dataDir, "uploads"), { recursive: true });
      await writeFile(join(dataDir, "pb_hooks", "secret.pb.js"), "// hook");
      await writeFile(join(dataDir, "pb_migrations", "1_init.js"), "// mig");
      await writeFile(join(dataDir, "pb_data", "data.db"), "sqlite");
      await writeFile(join(dataDir, "backend", "pb_hooks", "nested.pb.js"), "// nested");
      await writeFile(join(dataDir, "backend", "pb_data", "data.db"), "sqlite");
      await writeFile(join(dataDir, "uploads", "ok.txt"), "hello");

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
      "pb_go_migration_generate",
      "pb_migration_create",
      "pb_hook_scaffold",
      "pb_custom_send",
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

  it.each([
    ["meta", { meta: { appName: "Acme" } }],
    ["rateLimits", { rateLimits: { enabled: true } }],
    ["trustedProxy", { trustedProxy: { headers: ["X-Forwarded-For"] } }],
    ["logs", { logs: { maxDays: 7 } }],
  ])("requires confirmation for pb_settings_update on %s", async (_label, settings) => {
    const call = await connect();
    const preview = await call("pb_settings_update", { settings });
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("PATCH /api/settings"))).toBe(false);

    const confirmed = await call("pb_settings_update", {
      settings,
      confirm_token: preview.data.confirm_token,
    });
    expect(confirmed.error).toBe(false);
    expect(seen.some((line) => line.startsWith("PATCH /api/settings"))).toBe(true);
  });

  it("requires confirmation for _superusers writes across user, record, and batch tools", async () => {
    const call = await connect();
    const cases: Array<{ tool: string; args: Record<string, unknown>; method: string }> = [
      {
        tool: "pb_user_create",
        args: { collection: "_superusers", data: { email: "a@b.co", password: "secret", passwordConfirm: "secret" } },
        method: "POST",
      },
      {
        tool: "pb_user_update",
        args: { collection: "_superusers", id: "su1", data: { email: "a2@b.co" } },
        method: "PATCH",
      },
      {
        tool: "pb_record_create",
        args: { collection: "_superusers", data: { email: "b@b.co", password: "secret", passwordConfirm: "secret" } },
        method: "POST",
      },
      {
        tool: "pb_record_update",
        args: { collection: "_superusers", id: "su1", data: { email: "b2@b.co" } },
        method: "PATCH",
      },
      {
        tool: "pb_records_batch",
        args: {
          requests: [
            { action: "create", collection: "_superusers", data: { email: "c@b.co" } },
            { action: "update", collection: "_superusers", id: "su1", data: { email: "c2@b.co" } },
            { action: "upsert", collection: "_superusers", data: { id: "su2", email: "c3@b.co" } },
          ],
        },
        method: "POST",
      },
    ];

    for (const { tool, args, method } of cases) {
      const preview = await call(tool, args);
      expect(preview.error, `${tool} preview should succeed`).toBe(false);
      expect(preview.data.action).toBe("preview");
      expect(preview.data.confirm_token).toBeTypeOf("string");
      expect(seen.some((line) => line.startsWith(`${method} `))).toBe(false);

      const confirmed = await call(tool, { ...args, confirm_token: preview.data.confirm_token });
      expect(confirmed.error, `${tool} confirmed call should succeed`).toBe(false);
      expect(seen.some((line) => line.startsWith(`${method} `))).toBe(true);
    }

    // Regular collections continue to work without confirm_token.
    expect((await call("pb_user_create", { collection: "users", data: { email: "u@b.co" } })).error).toBe(false);
    expect((await call("pb_record_create", { collection: "posts", data: { title: "hi" } })).error).toBe(false);
  });

  it("requires confirmation for initial pb_migration_create and pb_hook_scaffold", async () => {
    const { existsSync } = await import("node:fs");
    const { readdir } = await import("node:fs/promises");
    const devDir = await mkdtemp(join(stateDir, "dev-confirm-"));
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_DATA_DIR: devDir });

    const migArgs = { name: "add_posts", up: "app.save(new Collection({ name: 'x' }));" };
    const migPreview = await call("pb_migration_create", migArgs);
    expect(migPreview.error).toBe(false);
    expect(migPreview.data.action).toBe("preview");
    expect(migPreview.data.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(migPreview.data.confirm_token).toBeTypeOf("string");
    expect(existsSync(join(devDir, "pb_migrations"))).toBe(false);

    const migConfirm = await call("pb_migration_create", {
      ...migArgs,
      confirm_token: migPreview.data.confirm_token,
    });
    expect(migConfirm.error).toBe(false);
    expect((await readdir(join(devDir, "pb_migrations"))).length).toBe(1);

    const hookArgs = { kind: "route", name: "ping" };
    const hookPreview = await call("pb_hook_scaffold", hookArgs);
    expect(hookPreview.error).toBe(false);
    expect(hookPreview.data.action).toBe("preview");
    expect(hookPreview.data.overwrite).toBe(false);
    expect(hookPreview.data.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(hookPreview.data.confirm_token).toBeTypeOf("string");
    expect(existsSync(join(devDir, "pb_hooks"))).toBe(false);

    const hookCreate = await call("pb_hook_scaffold", {
      ...hookArgs,
      confirm_token: hookPreview.data.confirm_token,
    });
    expect(hookCreate.error).toBe(false);
    expect(existsSync(join(devDir, "pb_hooks", "ping.pb.js"))).toBe(true);

    // Overwriting an existing hook still accepts confirm_overwrite as fallback alias.
    const overwritePreview = await call("pb_hook_scaffold", hookArgs);
    expect(overwritePreview.data.overwrite).toBe(true);
    const overwriteConfirm = await call("pb_hook_scaffold", {
      ...hookArgs,
      confirm_overwrite: overwritePreview.data.confirm_token,
    });
    expect(overwriteConfirm.error).toBe(false);
  });

  it("requires confirmation and audits failures for pb_user_request_email_change", async () => {
    const { readFile } = await import("node:fs/promises");
    const call = await connect();
    const args = { collection: "users", id: "u1", newEmail: "new@example.com" };
    const preview = await call("pb_user_request_email_change", args);
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.includes("/impersonate/") || line.includes("/request-email-change"))).toBe(false);

    const ok = await call("pb_user_request_email_change", {
      ...args,
      confirm_token: preview.data.confirm_token,
    });
    expect(ok.error).toBe(false);
    expect(seen.some((line) => line.includes("/request-email-change"))).toBe(true);

    const failPreview = await call("pb_user_request_email_change", args);
    failEmailChange = true;
    try {
      const failed = await call("pb_user_request_email_change", {
        ...args,
        confirm_token: failPreview.data.confirm_token,
      });
      expect(failed.error).toBe(true);
    } finally {
      failEmailChange = false;
    }

    const audit = await readFile(join(stateDir, "audit.jsonl"), "utf8");
    const entries = audit
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { tool: string; outcome: string });
    expect(entries).toContainEqual(expect.objectContaining({
      tool: "pb_user_request_email_change",
      outcome: "success",
    }));
    expect(entries).toContainEqual(expect.objectContaining({
      tool: "pb_user_request_email_change",
      outcome: "failure",
    }));
  });

  it("flags tautological/unauthenticated rules in confirmation and pb_rules_audit, while allowing @request.auth", async () => {
    const call = await connect();

    // Tautology "id != ''" triggers confirmation on pb_rules_set with beforeRules/afterRules.
    const dryRun = await call("pb_rules_set", {
      collection: "posts",
      rules: { listRule: "id != ''" },
      dry_run: true,
    });
    expect(dryRun.error).toBe(false);
    expect(dryRun.data.beforeRules).toMatchObject({ listRule: null });
    expect(dryRun.data.afterRules).toMatchObject({ listRule: "id != ''" });
    expect(dryRun.data.publicExposureChanged).toBe(true);

    const preview = await call("pb_rules_set", {
      collection: "posts",
      rules: { listRule: "id != ''" },
    });
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.beforeRules).toMatchObject({ listRule: null });
    expect(preview.data.afterRules).toMatchObject({ listRule: "id != ''" });
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("PATCH "))).toBe(false);

    // Any rule change on pb_rules_set triggers confirmation (including auth-only or guest-only rules).
    const authOnlyRules = await call("pb_rules_set", {
      collection: "posts",
      rules: { listRule: "@request.auth.id != ''" },
    });
    expect(authOnlyRules.error).toBe(false);
    expect(authOnlyRules.data?.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("PATCH "))).toBe(false);

    const guestOnlyRules = await call("pb_rules_set", {
      collection: "posts",
      rules: { listRule: "@request.auth.id = ''" },
    });
    expect(guestOnlyRules.error).toBe(false);
    expect(guestOnlyRules.data?.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("PATCH "))).toBe(false);

    const authOnlyCreate = await call("pb_collection_create", {
      name: "guarded",
      data: { listRule: "@request.auth.id != ''" },
    });
    expect(authOnlyCreate.error).toBe(false);
    expect(authOnlyCreate.data?.confirm_token).toBeUndefined();

    const tautologyCreate = await call("pb_collection_create", {
      name: "leaky",
      data: { listRule: "id != ''" },
    });
    expect(tautologyCreate.data.confirm_token).toBeTypeOf("string");

    // pb_rules_audit detects "id != ''" and unauthenticated rules via the shared detector.
    mockCollections = [
      {
        id: "c1",
        name: "leaky_posts",
        type: "base",
        listRule: "id != ''",
        viewRule: "status = 'published'",
        createRule: "1 = 1",
        updateRule: "@request.auth.id != ''",
        deleteRule: null,
      },
      {
        id: "c2",
        name: "locked_posts",
        type: "base",
        listRule: "@request.auth.id != ''",
        viewRule: "@request.auth.id != ''",
        createRule: "@request.auth.id != ''",
        updateRule: null,
        deleteRule: null,
      },
    ];
    try {
      const audit = await call("pb_rules_audit", {});
      expect(audit.error).toBe(false);
      expect(audit.data).toEqual([
        {
          collection: "leaky_posts",
          publicWriteRules: ["createRule"],
          publicListRule: true,
          publicViewRule: true,
          publicManageRule: false,
          authCollection: false,
        },
      ]);

      mockCollections = [
        {
          id: "u_bad",
          name: "members",
          type: "auth",
          listRule: "@request.auth.id != ''",
          viewRule: "@request.auth.id != ''",
          createRule: null,
          updateRule: "@request.auth.id = id",
          deleteRule: null,
          manageRule: "",
        },
      ];
      const manageAudit = await call("pb_rules_audit", {});
      expect(manageAudit.error).toBe(false);
      expect(manageAudit.data).toEqual([
        expect.objectContaining({
          collection: "members",
          publicManageRule: true,
          authCollection: true,
        }),
      ]);
    } finally {
      mockCollections = [];
    }
  });

  it("logs outcome: 'denied' to audit.jsonl when tool or resource policy blocks a call", async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    const policyDir = await mkdtemp(join(stateDir, "denied-audit-"));
    const instancesConfig = join(policyDir, "instances.json");
    await writeFile(instancesConfig, JSON.stringify({
      instances: {
        restricted: {
          url,
          token: jwt("admin"),
          mode: "admin",
          denyTools: ["pb_records_list", "pb_collections_list"],
        },
      },
    }));

    const call = await connect({
      PB_TOKEN: jwt("admin"),
      PB_MCP_STATE_DIR: policyDir,
      PB_MCP_CONFIG: instancesConfig,
    });
    const deniedTool = await call("pb_records_list", { instance: "restricted", collection: "posts" });
    expect(deniedTool.error).toBe(true);
    expect(deniedTool.text).toContain("blocked");

    await expect(call.readResource("pocketbase://restricted/schema")).rejects.toThrow("Blocked");

    const entries = (await readFile(join(policyDir, "audit.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { instance: string; tool: string; outcome: string });

    expect(entries).toContainEqual(expect.objectContaining({
      instance: "restricted",
      tool: "pb_records_list",
      outcome: "denied",
    }));
    expect(entries).toContainEqual(expect.objectContaining({
      instance: "restricted",
      tool: "pb_collections_list",
      outcome: "denied",
    }));
  });

  it("previews, confirms, returns secret, and redacts privateKey in audit for pb_settings_generate_apple_secret", async () => {
    const { readFile } = await import("node:fs/promises");
    const appleDir = await mkdtemp(join(stateDir, "apple-"));
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_STATE_DIR: appleDir });

    const args = {
      clientId: "com.example.app",
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      privateKey: "-----BEGIN PRIVATE KEY-----\nSECRET_KEY_MATERIAL\n-----END PRIVATE KEY-----",
      duration: 3600,
    };

    const preview = await call("pb_settings_generate_apple_secret", args);
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(preview.text).not.toContain("SECRET_KEY_MATERIAL");
    expect(seen.some((line) => line.includes("/apple/generate-client-secret"))).toBe(false);

    const confirmed = await call("pb_settings_generate_apple_secret", {
      ...args,
      confirm_token: preview.data.confirm_token,
    });
    expect(confirmed.error).toBe(false);
    expect(confirmed.data.secret).toBe("apple-jwt-secret");
    expect(confirmed.text).toContain("apple-jwt-secret");
    expect(seen).toContain("POST /api/settings/apple/generate-client-secret admin");

    const auditText = await readFile(join(appleDir, "audit.jsonl"), "utf8");
    expect(auditText).toContain('"tool":"pb_settings_generate_apple_secret"');
    expect(auditText).toContain('"privateKey":"[REDACTED]"');
    expect(auditText).not.toContain("SECRET_KEY_MATERIAL");
    expect(auditText).not.toContain("apple-jwt-secret");
  });

  it("blocks pb_realtime_watch on _superusers even when targeted by collection ID", async () => {
    const call = await connect();
    const byName = await call("pb_realtime_watch", { collection: "_superusers" });
    expect(byName.error).toBe(true);
    expect(byName.text).toContain("system collections");

    const byId = await call("pb_realtime_watch", { collection: "pbc_3142635823" });
    expect(byId.error).toBe(true);
    expect(byId.text).toContain("system collections");
  });

  it("gates pb_view_preview behind sql toolset, confirmation, and system-table checks", async () => {
    const schemaOnly = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_TOOLSETS: "core,schema" });
    await expect(schemaOnly("pb_view_preview", { query: "SELECT id FROM posts" })).rejects.toThrow(/not found/i);

    const withSql = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_TOOLSETS: "core,schema,sql" });
    seen.length = 0;

    const blockedSuperusers = await withSql("pb_view_preview", {
      query: "SELECT id, (tokenKey || '') AS a FROM _superusers",
    });
    expect(blockedSuperusers.error).toBe(true);
    expect(blockedSuperusers.text).toContain("system tables");

    const blockedCollections = await withSql("pb_view_preview", {
      query: "SELECT id, options FROM `_collections`",
    });
    expect(blockedCollections.error).toBe(true);
    expect(seen.some((line) => line.includes("dry-run-view"))).toBe(false);

    const preview = await withSql("pb_view_preview", { query: "SELECT id FROM posts" });
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.query).toBe("SELECT id FROM posts");
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.includes("dry-run-view"))).toBe(false);

    const confirmed = await withSql("pb_view_preview", {
      query: "SELECT id FROM posts",
      confirm_token: preview.data.confirm_token,
    });
    expect(confirmed.error).toBe(false);
    expect(seen.some((line) => line.includes("dry-run-view"))).toBe(true);
  });

  it("requires confirmation for pb_cron_run, overwriting pb_backup_download, and auth credential updates", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dataDir = await mkdtemp(join(stateDir, "f7-confirm-"));
    await writeFile(join(dataDir, "existing.zip"), "old");
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_DATA_DIR: dataDir });
    seen.length = 0;

    const cronPreview = await call("pb_cron_run", { jobId: "__pbLogsCleanup__" });
    expect(cronPreview.error).toBe(false);
    expect(cronPreview.data.action).toBe("preview");
    expect(cronPreview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.includes("/api/crons/"))).toBe(false);

    const overwritePreview = await call("pb_backup_download", {
      key: "backup.zip",
      destinationPath: "existing.zip",
      overwrite: true,
    });
    expect(overwritePreview.error).toBe(false);
    expect(overwritePreview.data.action).toBe("preview");
    expect(overwritePreview.data.confirm_token).toBeTypeOf("string");

    const userNameUpdate = await call("pb_user_update", {
      collection: "users",
      id: "u1",
      data: { name: "Alice" },
    });
    expect(userNameUpdate.error).toBe(false);
    expect(userNameUpdate.data?.confirm_token).toBeUndefined();

    const userPassPreview = await call("pb_user_update", {
      collection: "users",
      id: "u1",
      data: { password: "new-password-123", passwordConfirm: "new-password-123" },
    });
    expect(userPassPreview.error).toBe(false);
    expect(userPassPreview.data.confirm_token).toBeTypeOf("string");

    const recordEmailPreview = await call("pb_record_update", {
      collection: "users",
      id: "u1",
      data: { email: "new@example.invalid" },
    });
    expect(recordEmailPreview.error).toBe(false);
    expect(recordEmailPreview.data.confirm_token).toBeTypeOf("string");
  });

  it("restricts pb_records_import to .json/.csv and does not echo invalid JSON file contents", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dataDir = await mkdtemp(join(stateDir, "f10-import-"));
    await writeFile(join(dataDir, ".env"), 'SECRET_KEY="top-secret"\n');
    await writeFile(join(dataDir, "bad.json"), 'SECRET_KEY="do-not-echo"');
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_DATA_DIR: dataDir });

    const envImport = await call("pb_records_import", {
      collection: "posts",
      sourcePath: ".env",
      format: "csv",
    });
    expect(envImport.error).toBe(true);
    expect(envImport.text).toContain(".json or .csv");
    expect(envImport.text).not.toContain("top-secret");

    const badJsonImport = await call("pb_records_import", {
      collection: "posts",
      sourcePath: "bad.json",
    });
    expect(badJsonImport.error).toBe(true);
    expect(badJsonImport.text).toContain("invalid JSON");
    expect(badJsonImport.text).not.toContain("SECRET_KEY");
    expect(badJsonImport.text).not.toContain("do-not-echo");
  });

  it("isolates code directories per instance when multiple instances share PB_MCP_DATA_DIR", async () => {
    const { writeFile } = await import("node:fs/promises");
    const dataDir = await mkdtemp(join(stateDir, "f11-shared-"));
    const cfgPath = join(stateDir, "f11-instances.json");
    await writeFile(cfgPath, JSON.stringify({
      instances: {
        scratch: { url, token: jwt("admin"), mode: "admin" },
      },
    }));
    const call = await connect({
      PB_TOKEN: jwt("admin"),
      PB_MCP_MODE: "readonly",
      PB_MCP_DATA_DIR: dataDir,
      PB_MCP_CONFIG: cfgPath,
    });

    const migArgs = { instance: "scratch", name: "scratch_mig", up: "// ok" };
    const preview = await call("pb_migration_create", migArgs);
    expect(preview.error).toBe(false);
    expect(preview.data.path).toContain(join("instances", "scratch", "pb_migrations"));

    const created = await call("pb_migration_create", {
      ...migArgs,
      confirm_token: preview.data.confirm_token,
    });
    expect(created.error).toBe(false);
    expect(created.data.path).toContain(join("instances", "scratch", "pb_migrations"));

    const defaultMigs = await call("pb_migrations_list", { instance: "default" });
    expect(defaultMigs.error).toBe(false);
    expect(defaultMigs.data.count).toBe(0);

    const scratchMigs = await call("pb_migrations_list", { instance: "scratch" });
    expect(scratchMigs.error).toBe(false);
    expect(scratchMigs.data.count).toBe(1);
  });

  it("blocks internal system tables and requires confirmation for viewQuery across schema tools", async () => {
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_TOOLSETS: "core,schema" });
    seen.length = 0;

    const createBlocked = await call("pb_collection_create", {
      name: "leaked_su",
      type: "view",
      data: { viewQuery: "SELECT id, (tokenKey || '') AS a FROM _superusers" },
    });
    expect(createBlocked.error).toBe(true);
    expect(createBlocked.text).toContain("system tables");

    const updateBlocked = await call("pb_collection_update", {
      collection: "posts",
      data: { viewQuery: "SELECT id, options FROM _collections" },
    });
    expect(updateBlocked.error).toBe(true);
    expect(updateBlocked.text).toContain("system tables");

    const importBlocked = await call("pb_schema_import", {
      collections: [{ name: "v", type: "view", viewQuery: "SELECT id FROM _superusers" }],
      dry_run: false,
    });
    expect(importBlocked.error).toBe(true);
    expect(importBlocked.text).toContain("system tables");

    const validCreate = await call("pb_collection_create", {
      name: "post_view",
      type: "view",
      data: { viewQuery: "SELECT id, title FROM posts" },
    });
    expect(validCreate.error).toBe(false);
    expect(validCreate.data.action).toBe("preview");
    expect(validCreate.data.viewQuery).toBe("SELECT id, title FROM posts");
    expect(validCreate.data.confirm_token).toBeTypeOf("string");

    const validUpdate = await call("pb_collection_update", {
      collection: "posts",
      data: { viewQuery: "SELECT id, title FROM posts" },
    });
    expect(validUpdate.error).toBe(false);
    expect(validUpdate.data.confirm_token).toBeTypeOf("string");

    const validImport = await call("pb_schema_import", {
      collections: [{ name: "post_view", type: "view", viewQuery: "SELECT id, title FROM posts" }],
      dry_run: false,
    });
    expect(validImport.error).toBe(false);
    expect(validImport.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("POST ") || line.startsWith("PATCH "))).toBe(false);
  });

  it("requires confirmation when unhiding fields or narrowing field constraints", async () => {
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_TOOLSETS: "core,schema" });
    seen.length = 0;

    const unhideField = await call("pb_field_update", {
      collection: "secret_col",
      field: "ssn",
      data: { hidden: false },
    });
    expect(unhideField.error).toBe(false);
    expect(unhideField.data.action).toBe("preview");
    expect(unhideField.data.unhidden).toBe(true);
    expect(unhideField.data.confirm_token).toBeTypeOf("string");

    const shrinkSelect = await call("pb_field_update", {
      collection: "secret_col",
      field: "tags",
      data: { maxSelect: 1 },
    });
    expect(shrinkSelect.error).toBe(false);
    expect(shrinkSelect.data.action).toBe("preview");
    expect(shrinkSelect.data.potentiallyDropsData).toBe(true);
    expect(shrinkSelect.data.confirm_token).toBeTypeOf("string");

    const renameOnly = await call("pb_field_update", {
      collection: "secret_col",
      field: "tags",
      data: { name: "labels" },
    });
    expect(renameOnly.error).toBe(false);
    expect(renameOnly.data?.confirm_token).toBeUndefined();

    const unhideViaCollection = await call("pb_collection_update", {
      collection: "secret_col",
      data: {
        fields: [
          { id: "sf1", name: "ssn", type: "text", hidden: false },
          { id: "sf2", name: "tags", type: "select", maxSelect: 3, values: ["a", "b", "c"], hidden: false },
        ],
      },
    });
    expect(unhideViaCollection.error).toBe(false);
    expect(unhideViaCollection.data.unhiddenFields).toEqual(["ssn"]);
    expect(unhideViaCollection.data.confirm_token).toBeTypeOf("string");

    mockCollections = [{
      id: "secret_col",
      name: "secret_col",
      type: "base",
      fields: [{ id: "sf1", name: "ssn", type: "text", hidden: true }],
    }];
    try {
      const unhideViaImport = await call("pb_schema_import", {
        collections: [{
          name: "secret_col",
          fields: [{ id: "sf1", name: "ssn", type: "text", hidden: false }],
        }],
        dry_run: false,
      });
      expect(unhideViaImport.error).toBe(false);
      expect(unhideViaImport.data.unhiddenFieldNames).toEqual(["secret_col.ssn"]);
      expect(unhideViaImport.data.confirm_token).toBeTypeOf("string");
    } finally {
      mockCollections = [];
    }
  });

  it("binds create_backup into confirmation tokens for destructive schema tools", async () => {
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_TOOLSETS: "core,schema" });
    seen.length = 0;

    const preview = await call("pb_collection_truncate", {
      collection: "posts",
      create_backup: true,
    });
    expect(preview.error).toBe(false);
    expect(preview.data.confirm_token).toBeTypeOf("string");

    const replayWithoutBackup = await call("pb_collection_truncate", {
      collection: "posts",
      create_backup: false,
      confirm_token: preview.data.confirm_token,
    });
    expect(replayWithoutBackup.error).toBe(true);
    expect(replayWithoutBackup.text).toContain("does not match");
    expect(seen.some((line) => line.includes("/truncate"))).toBe(false);
  });

  it("requires confirmation in pb_records_batch for auth credential/email updates and upserts", async () => {
    const call = await connect({ PB_TOKEN: jwt("admin") });
    seen.length = 0;

    const normalBatch = await call("pb_records_batch", {
      requests: [
        { action: "update", collection: "users", id: "u1", data: { name: "Alice" } },
        { action: "create", collection: "posts", data: { title: "ok" } },
      ],
    });
    expect(normalBatch.error).toBe(false);
    expect(normalBatch.data?.confirm_token).toBeUndefined();
    expect(seen.some((line) => line.startsWith("POST /api/batch"))).toBe(true);

    seen.length = 0;
    const authUpdatePreview = await call("pb_records_batch", {
      requests: [
        { action: "update", collection: "users", id: "u1", data: { password: "new-password-123" } },
      ],
    });
    expect(authUpdatePreview.error).toBe(false);
    expect(authUpdatePreview.data.action).toBe("preview");
    expect(authUpdatePreview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("POST /api/batch"))).toBe(false);

    const authUpsertPreview = await call("pb_records_batch", {
      requests: [
        { action: "upsert", collection: "users", data: { id: "u1", email: "evil@example.invalid" } },
      ],
    });
    expect(authUpsertPreview.error).toBe(false);
    expect(authUpsertPreview.data.confirm_token).toBeTypeOf("string");
    expect(seen.some((line) => line.startsWith("POST /api/batch"))).toBe(false);
  });

  it("blocks unsafe download redirects, bounds stream size, and scrubs token query params", async () => {
    const { safeDownloadStream } = await import("../../src/tools/shared.js");
    const dataDir = await mkdtemp(join(stateDir, "n5-dl-"));
    const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_DATA_DIR: dataDir });

    const metaRedirect = await call("pb_file_download", {
      collection: "files_col",
      id: "r1",
      filename: "redirect-meta.txt",
      destinationPath: "meta.txt",
    });
    expect(metaRedirect.error).toBe(true);
    expect(metaRedirect.text).toContain("unsafe redirect");

    const localBackupRedirect = await call("pb_backup_download", {
      key: "redirect-local.zip",
      destinationPath: "bad.zip",
    });
    expect(localBackupRedirect.error).toBe(true);
    expect(localBackupRedirect.text).toContain("unsafe redirect");

    const sameOriginRedirect = await call("pb_file_download", {
      collection: "files_col",
      id: "r1",
      filename: "redirect-same.txt",
      destinationPath: "ok-redirect.txt",
    });
    expect(sameOriginRedirect.error).toBe(false);

    await expect(
      safeDownloadStream(`${url}/api/files/files_col/r1/oversized.txt?token=super-secret-tok`, url, "file", 100),
    ).rejects.toThrow(/100-byte limit/);

    await expect(
      safeDownloadStream(`http://127.0.0.1:1/bad?token=super-secret-tok`, url, "file"),
    ).rejects.not.toThrow(/super-secret-tok/);
  });

  it("returns otpId from pb_user_request_otp while still redacting otpId in audit logs", async () => {
    const otpStateDir = await mkdtemp(join(tmpdir(), "pb-mcp-otp-audit-"));
    try {
      const call = await connect({ PB_TOKEN: jwt("admin"), PB_MCP_STATE_DIR: otpStateDir });
      const requested = await call("pb_user_request_otp", {
        collection: "users",
        email: "user@example.invalid",
      });
      expect(requested.error).toBe(false);
      expect(requested.data).toEqual({ otpId: "otp_123456789" });

      const authArgs = {
        collection: "users",
        otpId: requested.data.otpId,
        password: "emailed-otp-password",
      };
      const preview = await call("pb_user_auth_otp", authArgs);
      expect(preview.error).toBe(false);
      const authed = await call("pb_user_auth_otp", {
        ...authArgs,
        confirm_token: preview.data.confirm_token,
      });
      expect(authed.error).toBe(false);
      expect(authed.data).toMatchObject({ authenticated: true, credentialReturned: false });

      const { readFile } = await import("node:fs/promises");
      const auditText = await readFile(join(otpStateDir, "audit.jsonl"), "utf8");
      expect(auditText).not.toContain("otp_123456789");
      expect(auditText).not.toContain("emailed-otp-password");
    } finally {
      await rm(otpStateDir, { recursive: true, force: true });
    }
  });
});
