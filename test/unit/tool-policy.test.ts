import { describe, expect, it } from "vitest";
import type { AppConfig } from "../../src/config.js";
import {
  isToolAllowed,
  isToolAllowedForAnyInstance,
  matchesToolPattern,
} from "../../src/safety/tool-policy.js";

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    instances: {
      default: { url: "http://127.0.0.1:8090", mode: "readonly" },
    },
    toolsets: ["core", "schema", "records"],
    httpHost: "127.0.0.1",
    httpPort: 8080,
    transport: "stdio",
    stateDir: "/tmp/pocketbase-mcp",
    ...overrides,
  };
}

describe("tool policy", () => {
  it("matches exact names and wildcard patterns", () => {
    expect(matchesToolPattern("pb_health", "pb_health")).toBe(true);
    expect(matchesToolPattern("pb_record_*", "pb_record_delete")).toBe(true);
    expect(matchesToolPattern("pb_record_?et", "pb_record_get")).toBe(true);
  });

  it("uses denylist before allowlist", () => {
    const policy = config({
      allowTools: ["pb_*"],
      denyTools: ["pb_sql_*", "pb_record_delete"],
    });
    expect(isToolAllowed(policy, "default", "pb_health")).toBe(true);
    expect(isToolAllowed(policy, "default", "pb_sql_query")).toBe(false);
    expect(isToolAllowed(policy, "default", "pb_record_delete")).toBe(false);
  });

  it("supports per-instance restrictions", () => {
    const policy = config({
      instances: {
        production: {
          url: "https://production.example.invalid",
          mode: "readonly",
          allowTools: ["pb_health", "pb_records_list"],
          denyTools: ["pb_records_*"],
        },
        staging: {
          url: "http://127.0.0.1:8091",
          mode: "write",
          allowTools: ["pb_record_*"],
        },
      },
    });
    expect(isToolAllowed(policy, "production", "pb_records_list")).toBe(false);
    expect(isToolAllowed(policy, "staging", "pb_record_create")).toBe(true);
    expect(isToolAllowedForAnyInstance(policy, "pb_record_create")).toBe(true);
  });
});
