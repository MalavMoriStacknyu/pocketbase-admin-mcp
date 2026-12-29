import { mkdir, realpath } from "node:fs/promises";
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
