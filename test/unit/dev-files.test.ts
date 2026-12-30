import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../../src/config.js";
import { listLocalDevFiles } from "../../src/tools/dev-m6.js";

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function config(dataDir: string): AppConfig {
  return {
    instances: {
      default: { url: "http://127.0.0.1:8090", mode: "admin" },
    },
    toolsets: ["dev"],
    dataDir,
    stateDir: "/tmp/pocketbase-mcp",
    httpHost: "127.0.0.1",
    httpPort: 8080,
    transport: "stdio",
  };
}

describe("local dev file discovery", () => {
  it("lists migrations and handles a missing directory", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pb-dev-files-"));
    tempDirectories.push(directory);
    const root = await realpath(directory);
    await mkdir(join(root, "pb_migrations"));
    writeFileSync(join(root, "pb_migrations", "100_create_posts.js"), "migrate(() => {});");
    await mkdir(join(root, "pb_hooks"));
    writeFileSync(join(root, "pb_hooks", "on_create.pb.js"), 'onRecordCreate((e) => e.next());');

    expect(await listLocalDevFiles(config(root), "pb_migrations"))
      .toEqual([expect.objectContaining({
        name: "100_create_posts.js",
        size: expect.any(Number),
        modifiedAt: expect.any(String),
      })]);
    expect(await listLocalDevFiles(config(root), "pb_hooks"))
      .toEqual([expect.objectContaining({ name: "on_create.pb.js" })]);
  });
});
