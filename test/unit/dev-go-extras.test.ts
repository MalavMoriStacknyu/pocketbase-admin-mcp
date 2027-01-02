import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createClients, createServer } from "../../src/server.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function connectDev() {
  const stateDir = mkdtempSync(join(tmpdir(), "pb-mcp-dev-extras-"));
  tempDirs.push(stateDir);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const config = loadConfig({
    PB_URL: "http://127.0.0.1:8090",
    PB_MCP_MODE: "readonly",
    PB_MCP_TOOLSETS: "dev",
    PB_MCP_STATE_DIR: stateDir,
  });
  await createServer(config, createClients(config)).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("Go developer docs, snippets, and prompts", () => {
  it("indexes modern PocketBase Go framework documentation in pb_docs_search", async () => {
    const client = await connectDev();
    const res = await client.callTool({ name: "pb_docs_search", arguments: { query: "golang" } });
    expect(res.isError).not.toBe(true);
    const data = (res.structuredContent as { data: { matches: Array<{ title: string; url: string }> } }).data;
    const titles = data.matches.map((m) => m.title);
    expect(titles).toEqual(expect.arrayContaining([
      "Go overview",
      "Go routing",
      "Go event hooks",
      "Go migrations",
      "Go records",
      "Go database",
      "Go jobs scheduling",
      "Go collections",
    ]));
  });

  it("generates both JS and Go snippets in pb_client_snippet", async () => {
    const client = await connectDev();

    const jsRes = await client.callTool({
      name: "pb_client_snippet",
      arguments: { collection: "posts", operation: "list", filter: "status = {:status}" },
    });
    expect(jsRes.isError).not.toBe(true);
    expect((jsRes.structuredContent as { data: { language: string; source: string } }).data).toMatchObject({
      language: "javascript",
      source: expect.stringContaining("pb.filter"),
    });

    for (const operation of ["list", "get", "create", "update", "delete"] as const) {
      const goRes = await client.callTool({
        name: "pb_client_snippet",
        arguments: {
          collection: "posts",
          operation,
          target: "go",
          ...(operation === "list" ? { filter: "status = {:status}" } : {}),
        },
      });
      expect(goRes.isError).not.toBe(true);
      const data = (goRes.structuredContent as { data: { language: string; source: string } }).data;
      expect(data.language).toBe("go");
      expect(data.source).toContain("posts");
      expect(data.source).not.toContain("Dao(");
    }
  });

  it("exposes write_migration (js/go) and write_go_hook prompts", async () => {
    const client = await connectDev();
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("write_go_hook");

    const goMig = await client.getPrompt({
      name: "write_migration",
      arguments: { description: "add posts collection", target: "go" },
    });
    expect(JSON.stringify(goMig.messages)).toContain("m.Register");
    expect(JSON.stringify(goMig.messages)).toContain("core.App");

    const goHook = await client.getPrompt({
      name: "write_go_hook",
      arguments: { description: "custom health route", kind: "route" },
    });
    expect(JSON.stringify(goHook.messages)).toContain("se.Router");
    expect(JSON.stringify(goHook.messages)).toContain("pb_custom_send");
  });
});
