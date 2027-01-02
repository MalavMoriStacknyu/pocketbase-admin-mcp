import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertNotReserved, prepareWritePath } from "../../src/util/paths.js";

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

  it("blocks PocketBase reserved directories by default and allows ordinary or opted-in paths", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pb-paths-reserved-")));
    const root = join(base, "root");
    await mkdir(root);
    await mkdir(join(root, "pb_hooks"));
    await symlink(join(root, "pb_hooks"), join(root, "alias"), "junction");

    for (const candidate of ["pb_hooks/evil.pb.js", "PB_HOOKS/evil.pb.js", "pb_migrations/1.js", "pb_data/data.db", "alias/evil.pb.js"]) {
      await expect(prepareWritePath(root, candidate, "outside")).rejects.toThrow(/reserved/i);
    }
    expect(existsSync(join(root, "pb_migrations"))).toBe(false);
    expect(existsSync(join(root, "pb_data"))).toBe(false);

    expect(() => assertNotReserved(root, join(root, "pb_hooks_backup", "ok.txt"), "reserved")).not.toThrow();
    expect(() => assertNotReserved(root, join(root, "exports", "pb_hooks", "ok.txt"), "reserved")).toThrow();
    expect(() => assertNotReserved(root, join(root, "backend", "pb_hooks", "x.pb.js"), "reserved")).toThrow();
    expect(() => assertNotReserved(root, join(root, "backend", "pb_data", "data.db"), "reserved")).toThrow();
    expect(() => assertNotReserved(root, join(root, "backend", "pb_migrations", "1.js"), "reserved")).toThrow();
    await expect(prepareWritePath(root, "backend/pb_hooks/x.pb.js", "outside")).rejects.toThrow(/reserved/i);
    await expect(prepareWritePath(join(root, "pb_hooks"), "ok.txt", "outside")).rejects.toThrow(/reserved/i);
    await expect(prepareWritePath(root, "pb_hooks_backup/ok.txt", "outside")).resolves.toBe(join(root, "pb_hooks_backup", "ok.txt"));
    await expect(prepareWritePath(root, "pb_migrations/1.js", "outside", { allowReserved: true })).resolves.toBe(join(root, "pb_migrations", "1.js"));

    await mkdir(join(root, "safe"));
    await symlink(join(root, "safe"), join(root, "safe_link"), "junction");
    await expect(prepareWritePath(root, "safe_link/file.txt", "outside")).resolves.toBe(join(root, "safe", "file.txt"));

    await rm(base, { recursive: true, force: true });
  });
});
