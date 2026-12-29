import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareWritePath } from "../../src/util/paths.js";

describe("prepareWritePath", () => {
  it("rejects escapes without creating directories outside the root", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pb-paths-")));
    const root = join(base, "root");
    await mkdir(root);
    await mkdir(join(base, "other"));
    await symlink(join(base, "other"), join(root, "link"), "junction");
    await expect(prepareWritePath(root, "../escaped/file", "outside")).rejects.toThrow("outside");
    await expect(prepareWritePath(root, "link/sub/file", "outside")).rejects.toThrow("outside");
    expect(existsSync(join(base, "escaped"))).toBe(false);
    expect(existsSync(join(base, "other", "sub"))).toBe(false);
    await expect(prepareWritePath(root, "a/b/file", "outside")).resolves.toBe(join(root, "a", "b", "file"));
    await rm(base, { recursive: true, force: true });
  });
});
