import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendAudit } from "../../src/safety/audit.js";

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("mutation audit log", () => {
  it("appends JSONL entries with redacted arguments", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pocketbase-mcp-audit-"));
    tempDirectories.push(directory);

    await appendAudit(directory, {
      instance: "default",
      tool: "pb_record_create",
      arguments: { collection: "users", data: { password: "do-not-log" } },
      outcome: "success",
    });

    const entry = JSON.parse(readFileSync(join(directory, "audit.jsonl"), "utf8")) as {
      time: string;
      outcome: string;
      arguments: { data: { password: string } };
    };
    expect(entry.time).toBeTruthy();
    expect(entry.outcome).toBe("success");
    expect(entry.arguments.data.password).toBe("[REDACTED]");
    expect(JSON.stringify(entry)).not.toContain("do-not-log");
  });
});
