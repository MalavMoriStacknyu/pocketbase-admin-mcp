import { randomBytes } from "node:crypto";
import { constants, existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const RESERVED_PB_DIRS = new Set(["pb_hooks", "pb_migrations", "pb_data"]);
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

export function normalizePathKey(targetPath: string): string {
  const normalized = resolve(targetPath);
  return CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized;
}

export function isWithin(root: string, candidate: string): boolean {
  const left = CASE_INSENSITIVE_FS ? root.toLowerCase() : root;
  const right = CASE_INSENSITIVE_FS ? candidate.toLowerCase() : candidate;
  return right === left || right.startsWith(`${left}${sep}`);
}

export function assertNotReserved(root: string, resolved: string, message: string): void {
  const rel = relative(root, resolved);
  if (!rel || isAbsolute(rel)) return;
  if (rel.split(/[\\/]/).some((segment) => RESERVED_PB_DIRS.has(segment.toLowerCase()))) {
    throw new Error(message);
  }
}

export function hasReservedSegment(targetPath: string): boolean {
  return targetPath
    .split(/[\\/]/)
    .some((segment) => RESERVED_PB_DIRS.has(segment.toLowerCase()));
}

function containsUnsafePocketBaseTree(dir: string, depth: number): boolean {
  if (depth > 3) return false;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (depth === 0 && lower === "data.db" && entry.isFile()) {
      return true;
    }
    if (!entry.isDirectory()) continue;
    if (lower === "pb_data") return true;
    if (depth > 0 && RESERVED_PB_DIRS.has(lower)) return true;
    if (containsUnsafePocketBaseTree(join(dir, entry.name), depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * Ensures PB_MCP_DATA_DIR is not inside a PocketBase reserved directory and does not
 * point at a PocketBase runtime data directory or project root with nested pb_* folders.
 */
export function assertSafeDataDir(dataDir: string): void {
  const resolved = resolve(dataDir);
  if (hasReservedSegment(resolved)) {
    throw new Error(
      "PB_MCP_DATA_DIR must not be inside a PocketBase reserved directory (pb_hooks, pb_migrations, pb_data).",
    );
  }
  if (!existsSync(resolved)) return;
  const real = realpathSync(resolved);
  if (hasReservedSegment(real)) {
    throw new Error(
      "PB_MCP_DATA_DIR must not resolve inside a PocketBase reserved directory (pb_hooks, pb_migrations, pb_data).",
    );
  }
  if (containsUnsafePocketBaseTree(real, 0)) {
    throw new Error(
      "PB_MCP_DATA_DIR must be a dedicated directory separate from PocketBase pb_data or nested pb_hooks/pb_migrations folders.",
    );
  }
}

// root must already be a realpath. Containment is checked before any directory is created.
export async function prepareWritePath(
  root: string,
  path: string,
  message: string,
  options?: { allowReserved?: boolean; reservedMessage?: string },
): Promise<string> {
  const resolved = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const allowReserved = options?.allowReserved ?? false;
  const reservedMessage =
    options?.reservedMessage ?? "Path must not target PocketBase reserved directories (pb_hooks, pb_migrations, pb_data).";
  if (hasReservedSegment(root)) {
    throw new Error(reservedMessage);
  }
  if (!allowReserved) {
    assertNotReserved(root, resolved, reservedMessage);
  }
  let existing = dirname(resolved);
  let real: string | undefined;
  while (real === undefined) {
    try {
      real = await realpath(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      existing = dirname(existing);
    }
  }
  if (!isWithin(root, real)) throw new Error(message);
  if (!allowReserved) {
    assertNotReserved(root, real, reservedMessage);
  }
  await mkdir(dirname(resolved), { recursive: true });
  const realDir = await realpath(dirname(resolved));
  if (!isWithin(root, realDir)) throw new Error(message);
  const canonical = join(realDir, basename(resolved));
  if (!allowReserved) {
    assertNotReserved(root, canonical, reservedMessage);
  }
  return canonical;
}

// Streams into a path from prepareWritePath. A failed write leaves no partial or truncated file.
export async function writeContents(
  path: string,
  contents: string | Uint8Array | AsyncIterable<Uint8Array>,
  overwrite = false,
): Promise<void> {
  const target = overwrite ? `${path}.${randomBytes(6).toString("hex")}.part` : path;
  const handle = await open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    if (overwrite) await rename(target, path);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
}
