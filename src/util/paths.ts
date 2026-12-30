import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

// root must already be a realpath. Containment is checked before any directory is created.
export async function prepareWritePath(root: string, path: string, message: string): Promise<string> {
  const resolved = isAbsolute(path) ? resolve(path) : resolve(root, path);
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
  await mkdir(dirname(resolved), { recursive: true });
  if (!isWithin(root, await realpath(dirname(resolved)))) throw new Error(message);
  return resolved;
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
