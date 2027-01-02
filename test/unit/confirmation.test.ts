import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeConfirmation, createConfirmation } from "../../src/safety/confirmation.js";

const tempDirectories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocketbase-mcp-confirmation-"));
  tempDirectories.push(directory);
  return directory;
}

describe("delete confirmation tokens", () => {
  it("binds tokens to instance, arguments, and preview, and consumes each once", async () => {
    const stateDir = stateDirectory();
    const secret = "confirmation-secret-for-tests-123456";
    const args = { collection: "posts", id: "record-1" };
    const preview = { affectedRecords: 2, affectedFileReferences: 1 };
    const token = createConfirmation(secret, "staging", "delete", args, preview);

    await expect(consumeConfirmation(stateDir, secret, token, "staging", "delete", args, preview))
      .resolves.toBeUndefined();
    await expect(consumeConfirmation(stateDir, secret, token, "staging", "delete", args, preview))
      .rejects.toThrow("already been used");

    const otherToken = createConfirmation(secret, "staging", "delete", args, preview);
    await expect(consumeConfirmation(
      stateDir,
      secret,
      otherToken,
      "staging",
      "delete",
      { ...args, id: "record-2" },
      preview,
    )).rejects.toThrow("does not match");
    await expect(consumeConfirmation(
      stateDir,
      secret,
      otherToken,
      "production",
      "delete",
      args,
      preview,
    )).rejects.toThrow("does not match");
  });

  it("rejects expired and altered tokens", async () => {
    const stateDir = stateDirectory();
    const secret = "confirmation-secret-for-tests-123456";
    const args = { id: "record-1" };
    const preview = { affectedRecords: 1 };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const token = createConfirmation(secret, "default", "delete", args, preview);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    await expect(consumeConfirmation(stateDir, secret, token, "default", "delete", args, preview))
      .rejects.toThrow("expired");

    const freshToken = createConfirmation(secret, "default", "delete", args, preview);
    const [payload, signature] = freshToken.split(".");
    const tamperedLast = signature!.at(-1) === "A" ? "B" : "A";
    await expect(consumeConfirmation(
      stateDir,
      secret,
      `${payload}.${signature!.slice(0, -1)}${tamperedLast}`,
      "default",
      "delete",
      args,
      preview,
    )).rejects.toThrow("Invalid confirmation token");
  });

  it("ignores undefined object properties consistently with JSON serialization", async () => {
    const stateDir = stateDirectory();
    const secret = "confirmation-secret-for-tests-123456";
    const preview = { ok: true };
    const token = createConfirmation(secret, "default", "update", { id: "1", extra: undefined }, preview);
    await expect(
      consumeConfirmation(stateDir, secret, token, "default", "update", { id: "1" }, preview),
    ).resolves.toBeUndefined();
  });
});
