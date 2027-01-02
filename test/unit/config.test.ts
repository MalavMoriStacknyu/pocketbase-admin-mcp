import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadConfig", () => {
  it("uses safe defaults and keeps core enabled", () => {
    const config = loadConfig({});

    expect(config.instances.default).toEqual({
      url: "http://127.0.0.1:8090",
      mode: "readonly",
    });
    expect(config.toolsets).toEqual(["core", "schema", "records"]);
  });

  it("parses global tool allow and deny patterns", () => {
    const config = loadConfig({
      PB_MCP_ALLOW_TOOLS: "pb_record_*,pb_health",
      PB_MCP_DENY_TOOLS: "pb_record_delete",
    });

    expect(config.allowTools).toEqual(["pb_record_*", "pb_health"]);
    expect(config.denyTools).toEqual(["pb_record_delete"]);
  });

  it("marks only explicitly disposable instances", () => {
    expect(loadConfig({}).instances.default.disposable).toBeUndefined();
    expect(loadConfig({ PB_MCP_DISPOSABLE: "true" }).instances.default.disposable).toBe(true);
  });

  it("rejects mixed or incomplete authentication credentials", () => {
    expect(() => loadConfig({ PB_TOKEN: "static-token", PB_EMAIL: "admin@example.invalid", PB_PASSWORD: "password" }))
      .toThrow("Set either PB_TOKEN or PB_EMAIL/PB_PASSWORD, not both");
    expect(() => loadConfig({ PB_EMAIL: "admin@example.invalid" }))
      .toThrow("Set both PB_EMAIL and PB_PASSWORD");
  });

  it("rejects URLs that could expose embedded credentials in health output", () => {
    expect(() => loadConfig({ PB_URL: "https://admin:secret@example.invalid" }))
      .toThrow("do not include embedded credentials");
  });

  it("allows HTTP only for loopback and rejects remote plain HTTP", () => {
    expect(loadConfig({ PB_URL: "http://127.0.0.1:8090" }).instances.default.url)
      .toBe("http://127.0.0.1:8090");
    expect(() => loadConfig({ PB_URL: "http://pocketbase.example.invalid" }))
      .toThrow("HTTP only for localhost");
  });

  it("blocks writes to remote instances unless explicitly allowed", () => {
    const env = { PB_URL: "https://pocketbase.example.invalid", PB_MCP_MODE: "write" };
    expect(() => loadConfig(env)).toThrow("PB_MCP_ALLOW_REMOTE_WRITES");
    expect(loadConfig({ ...env, PB_MCP_ALLOW_REMOTE_WRITES: "true" }).instances.default.mode).toBe("write");
  });

  it("loads named instances without exposing credentials through health configuration", () => {
    const directory = mkdtempSync(join(tmpdir(), "pocketbase-mcp-config-"));
    tempDirectories.push(directory);
    writeFileSync(join(directory, "instances.json"), JSON.stringify({
      instances: {
        staging: {
          url: "https://staging.example.invalid",
          token: "staging-secret",
          mode: "readonly",
        },
      },
    }));

    const config = loadConfig({
      PB_MCP_CONFIG: "instances.json",
      PB_MCP_TOOLSETS: "records,sql",
    }, directory);

    expect(config.instances.staging).toEqual({
      url: "https://staging.example.invalid",
      token: "staging-secret",
      mode: "readonly",
    });
    expect(config.toolsets).toEqual(["core", "records", "sql"]);
  });

  it("reserves the default instance for environment configuration", () => {
    const directory = mkdtempSync(join(tmpdir(), "pocketbase-mcp-config-"));
    tempDirectories.push(directory);
    writeFileSync(join(directory, "instances.json"), JSON.stringify({
      instances: {
        default: { url: "https://replacement.example.invalid" },
      },
    }));

    expect(() => loadConfig({ PB_MCP_CONFIG: "instances.json" }, directory))
      .toThrow("instances.default: The default instance is configured through environment variables");
  });

  it("validates HTTP transport settings and requires a bearer token", () => {
    expect(() => loadConfig({ PB_MCP_TRANSPORT: "http" }))
      .toThrow("PB_MCP_HTTP_TOKEN is required");
    expect(() => loadConfig({
      PB_MCP_TRANSPORT: "http",
      PB_MCP_HTTP_TOKEN: "x".repeat(31),
    })).toThrow("PB_MCP_HTTP_TOKEN");
    expect(() => loadConfig({
      PB_MCP_TRANSPORT: "http",
      PB_MCP_HTTP_TOKEN: "http-secret-0123456789abcdefghijklmnop",
      PB_MCP_HTTP_HOST: "0.0.0.0",
    })).toThrow("PB_MCP_HTTP_HOST must be localhost");
    const httpToken = "x".repeat(32);
    expect(loadConfig({
      PB_MCP_TRANSPORT: "http",
      PB_MCP_HTTP_TOKEN: httpToken,
      PB_MCP_HTTP_HOST: "127.0.0.1",
      PB_MCP_HTTP_PORT: "8091",
    })).toMatchObject({
      httpToken,
      httpHost: "127.0.0.1",
      httpPort: 8091,
      transport: "http",
    });
  });
});

describe("disposable instances", () => {
  it("does not apply PB_MCP_DISPOSABLE to named instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-disposable-"));
    tempDirectories.push(dir);
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({
      instances: { other: { url: "http://127.0.0.1:9000", disposable: false } },
    }));
    const config = loadConfig({ PB_MCP_DISPOSABLE: "true", PB_MCP_CONFIG: path });
    expect(config.instances.default?.disposable).toBe(true);
    expect(config.instances.other?.disposable).toBe(false);
  });
});

describe("PB_MCP_DATA_DIR validation", () => {
  it("rejects PB_MCP_DATA_DIR inside reserved dirs or containing PocketBase runtime/nested dirs", () => {
    const base = mkdtempSync(join(tmpdir(), "pb-datadir-"));
    tempDirectories.push(base);

    expect(() => loadConfig({ PB_MCP_DATA_DIR: join(base, "pb_hooks") })).toThrow(/PB_MCP_DATA_DIR/);
    expect(() => loadConfig({ PB_MCP_DATA_DIR: join(base, "pb_data", "sub") })).toThrow(/PB_MCP_DATA_DIR/);

    const directDb = join(base, "direct-db");
    mkdirSync(directDb);
    writeFileSync(join(directDb, "data.db"), "sqlite");
    expect(() => loadConfig({ PB_MCP_DATA_DIR: directDb })).toThrow(/PB_MCP_DATA_DIR/);

    const withPbData = join(base, "with-pb-data");
    mkdirSync(join(withPbData, "pb_data"), { recursive: true });
    expect(() => loadConfig({ PB_MCP_DATA_DIR: withPbData })).toThrow(/PB_MCP_DATA_DIR/);

    const nestedHooks = join(base, "nested-hooks");
    mkdirSync(join(nestedHooks, "backend", "pb_hooks"), { recursive: true });
    expect(() => loadConfig({ PB_MCP_DATA_DIR: nestedHooks })).toThrow(/PB_MCP_DATA_DIR/);

    const validMcpDir = join(base, "mcp-data");
    mkdirSync(join(validMcpDir, "pb_migrations"), { recursive: true });
    mkdirSync(join(validMcpDir, "pb_hooks"), { recursive: true });
    expect(loadConfig({ PB_MCP_DATA_DIR: validMcpDir }).dataDir).toBe(validMcpDir);
  });

  it("supports distinct per-instance dataDir in PB_MCP_CONFIG and rejects duplicates", () => {
    const base = mkdtempSync(join(tmpdir(), "pb-inst-datadir-"));
    tempDirectories.push(base);
    const defaultDir = join(base, "default-data");
    const scratchDir = join(base, "scratch-data");
    mkdirSync(defaultDir);
    mkdirSync(scratchDir);
    const cfgPath = join(base, "instances.json");
    writeFileSync(cfgPath, JSON.stringify({
      instances: {
        scratch: { url: "http://127.0.0.1:8091", mode: "admin", dataDir: "./scratch-data" },
      },
    }));
    const cfg = loadConfig({ PB_MCP_CONFIG: cfgPath, PB_MCP_DATA_DIR: defaultDir });
    expect(cfg.dataDir).toBe(defaultDir);
    expect(cfg.instances.scratch?.dataDir).toBe(scratchDir);

    writeFileSync(cfgPath, JSON.stringify({
      instances: {
        scratch: { url: "http://127.0.0.1:8091", mode: "admin", dataDir: defaultDir },
      },
    }));
    expect(() => loadConfig({ PB_MCP_CONFIG: cfgPath, PB_MCP_DATA_DIR: defaultDir }))
      .toThrow(/must not duplicate/);
  });
});
