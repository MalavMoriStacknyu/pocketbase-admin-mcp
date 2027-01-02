import { createServer as createHttp, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createClients, createServer } from "../../src/server.js";
import { validateCustomPath } from "../../src/tools/custom-send.js";

const jwt = (who: string) =>
  `h.${Buffer.from(JSON.stringify({ exp: 4e9, who })).toString("base64url")}.s`;

let pocketBase: Server;
let url: string;
let stateDir: string;
const seen: Array<{ method: string; path: string; who: string; customHeader?: string; body?: string }> = [];

beforeAll(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pb-mcp-custom-send-"));
  pocketBase = createHttp(async (req, res) => {
    const reqUrl = req.url ?? "/";
    const path = reqUrl.split("?")[0]!;
    const who = req.headers.authorization === jwt("admin")
      ? "admin"
      : req.headers.authorization === jwt("user")
        ? "user"
        : "guest";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    seen.push({
      method: req.method ?? "GET",
      path: reqUrl,
      who,
      customHeader: typeof req.headers["x-custom-test"] === "string" ? req.headers["x-custom-test"] : undefined,
      body: bodyText || undefined,
    });

    if (path.endsWith("/impersonate/u1")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ token: jwt("user"), record: { id: "u1" } }));
      return;
    }
    if (path === "/api/collections/users") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "users", name: "users", type: "auth", fields: [] }));
      return;
    }
    if (path === "/api/collections/_superusers") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "_superusers", name: "_superusers", type: "auth", fields: [] }));
      return;
    }
    if (path === "/api/custom/text") {
      res.setHeader("content-type", "text/plain");
      res.end("pong");
      return;
    }
    if (path === "/api/custom/redirect") {
      res.statusCode = 302;
      res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
      res.end();
      return;
    }
    if (path === "/api/custom/unauth") {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    if (path === "/api/custom/echo-headers") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        headers: {
          authorization: req.headers.authorization ?? null,
          cookie: "sid=secret-cookie",
        },
        rawToken: req.headers.authorization ?? null,
      }));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, who, path: reqUrl, apiKey: "should-redact", echo: bodyText || null }));
  });
  await new Promise<void>((resolve) => pocketBase.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(pocketBase.address() as { port: number }).port}`;
});

afterAll(async () => {
  pocketBase.closeAllConnections();
  pocketBase.close();
  await rm(stateDir, { recursive: true, force: true });
});

async function connect(mode: "readonly" | "write" | "admin", customStateDir = stateDir) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const config = loadConfig({
    PB_URL: url,
    PB_TOKEN: jwt("admin"),
    PB_MCP_MODE: mode,
    PB_MCP_TOOLSETS: "dev",
    PB_MCP_STATE_DIR: customStateDir,
    PB_MCP_CONFIRMATION_SECRET: "x".repeat(32),
  });
  await createServer(config, createClients(config)).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return async (args: Record<string, unknown>) => {
    seen.length = 0;
    const result = await client.callTool({ name: "pb_custom_send", arguments: args });
    const data = (result.structuredContent as { data?: any } | undefined)?.data;
    return { error: result.isError === true, data, text: JSON.stringify(result.content) };
  };
}

describe("pb_custom_send", () => {
  it.each([
    "api/custom",
    "//evil.com/x",
    "https://evil.com/x",
    "/api/custom\\evil",
    "/api/custom@evil",
    "/api/custom#frag",
    "/api/custom/../sql",
    "/api/custom/%2e%2e/sql",
    "/api/%2fsql",
    "/api/sql",
    "/API/SQL",
    "/api/%73%71%6c",
    "/api/%2573ql",
    "/api/collections",
    "/api/collections/posts/records",
    "/api/settings",
    "/api/backups",
    "/api/logs",
    "/api/crons",
    "/api/files/token",
    "/api/batch",
    "/api/realtime",
    "/api/admins",
    "/api/health",
    "/_",
    "/_/settings",
  ])("rejects blocked or unsafe path %j", (badPath) => {
    expect(() => validateCustomPath(badPath)).toThrow();
  });

  it.each([
    "/api/custom/hello",
    "/api/v1/orders?status=open",
    "/api/collections-summary",
    "/webhooks/stripe",
    "/healthz",
  ])("allows safe custom path %j", (goodPath) => {
    expect(() => validateCustomPath(goodPath)).not.toThrow();
  });

  it("enforces mode and authAs rules for guest, user, and superuser", async () => {
    const roCall = await connect("readonly");
    const guestRead = await roCall({ path: "/api/custom/ping", query: { a: "1" }, headers: { "X-Custom-Test": "ok" } });
    expect(guestRead.error).toBe(false);
    expect(guestRead.data.status).toBe(200);
    expect(guestRead.data.body.who).toBe("guest");
    expect(guestRead.data.body.apiKey).toBe("[REDACTED]");
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/custom/ping?a=1", who: "guest", customHeader: "ok" });

    expect((await roCall({
      path: "/api/custom/ping",
      authAs: "user",
      asUser: { collection: "users", id: "u1" },
    })).error).toBe(true);
    expect((await roCall({ path: "/api/custom/ping", authAs: "superuser" })).error).toBe(true);
    expect((await roCall({ path: "/api/custom/do", method: "POST" })).error).toBe(true);

    const writeCall = await connect("write");
    const userRead = await writeCall({
      path: "/api/custom/ping",
      authAs: "user",
      asUser: { collection: "users", id: "u1" },
    });
    expect(userRead.error).toBe(false);
    expect(userRead.data.body.who).toBe("user");
    expect((await writeCall({ path: "/api/custom/ping", authAs: "superuser" })).error).toBe(true);
    expect((await writeCall({
      path: "/api/custom/ping",
      authAs: "user",
      asUser: { collection: "_superusers", id: "u1" },
    })).error).toBe(true);

    const adminCall = await connect("admin");
    const superRead = await adminCall({ path: "/api/custom/ping", authAs: "superuser" });
    expect(superRead.error).toBe(false);
    expect(superRead.data.body.who).toBe("admin");
  });

  it("requires confirmation for mutating methods, blocks forbidden headers, and audits calls", async () => {
    const auditDir = await mkdtemp(join(stateDir, "audit-"));
    const call = await connect("write", auditDir);

    const badHeader = await call({ path: "/api/custom/ping", headers: { Authorization: "Bearer evil" } });
    expect(badHeader.error).toBe(true);
    expect(badHeader.text).toContain("Authorization");

    const overrideHeader = await call({
      path: "/api/custom/ping",
      headers: { "X-HTTP-Method-Override": "DELETE" },
    });
    expect(overrideHeader.error).toBe(true);
    expect(overrideHeader.text).toContain("X-HTTP-Method-Override");

    const dryRun = await call({ path: "/api/custom/items", method: "POST", body: { name: "a" }, dry_run: true });
    expect(dryRun.error).toBe(false);
    expect(dryRun.data.wouldMutate).toBe(true);
    expect(seen).toEqual([]);

    const preview = await call({ path: "/api/custom/items", method: "POST", body: { name: "a" } });
    expect(preview.error).toBe(false);
    expect(preview.data.action).toBe("preview");
    expect(preview.data.confirm_token).toBeTypeOf("string");
    expect(seen).toEqual([]);

    const executed = await call({
      path: "/api/custom/items",
      method: "POST",
      body: { name: "a" },
      confirm_token: preview.data.confirm_token,
    });
    expect(executed.error).toBe(false);
    expect(executed.data.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/custom/items", who: "guest" });

    const audit = await readFile(join(auditDir, "audit.jsonl"), "utf8");
    expect(audit).toContain('"tool":"pb_custom_send"');
    expect(audit).toContain('"outcome":"success"');
  });

  it("handles plain-text responses, 401 responses, and does not follow redirects", async () => {
    const call = await connect("admin");

    const textRes = await call({ path: "/api/custom/text" });
    expect(textRes.error).toBe(false);
    expect(textRes.data.body).toBe("pong");

    const redirectRes = await call({ path: "/api/custom/redirect" });
    expect(redirectRes.error).toBe(false);
    expect(redirectRes.data.status).toBe(302);
    expect(redirectRes.data.headers.location).toBe("http://169.254.169.254/latest/meta-data/");

    const unauthRes = await call({ path: "/api/custom/unauth", authAs: "superuser" });
    expect(unauthRes.error).toBe(false);
    expect(unauthRes.data.status).toBe(401);
    expect(unauthRes.data.ok).toBe(false);
  });

  it("omits query values and string bodies from audit logs and scrubs echoed auth tokens/headers", async () => {
    const auditDir = await mkdtemp(join(stateDir, "audit-f8-f9-"));
    const call = await connect("admin", auditDir);

    const echoRes = await call({
      path: "/api/custom/echo-headers?token=secret-query-val",
      authAs: "superuser",
    });
    expect(echoRes.error).toBe(false);
    expect(echoRes.data.body.headers.authorization).toBe("[REDACTED]");
    expect(echoRes.data.body.headers.cookie).toBe("[REDACTED]");
    expect(echoRes.data.body.rawToken).toBe("[REDACTED]");
    expect(echoRes.text).not.toContain(jwt("admin"));

    const bodyArgs = {
      path: "/api/custom/items?secret=query-secret-2",
      method: "POST",
      body: "password=super-secret-form-body",
      query: { code: "query-param-secret" },
    };
    const preview = await call(bodyArgs);
    expect(preview.error).toBe(false);
    const confirmed = await call({ ...bodyArgs, confirm_token: preview.data.confirm_token });
    expect(confirmed.error).toBe(false);

    const audit = await readFile(join(auditDir, "audit.jsonl"), "utf8");
    expect(audit).not.toContain("secret-query-val");
    expect(audit).not.toContain("query-secret-2");
    expect(audit).not.toContain("query-param-secret");
    expect(audit).not.toContain("super-secret-form-body");
    expect(audit).toContain('"queryKeys":["code","secret"]');
    expect(audit).toContain('"sha256"');
  });
});
