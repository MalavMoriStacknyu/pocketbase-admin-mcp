import { mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { assertNotReserved, isWithin } from "../util/paths.js";
import { toolResult } from "../util/output.js";

export const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const destructiveAnnotations = {
  ...writeAnnotations,
  destructiveHint: true,
} as const;

export function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function instanceClient(
  clients: Map<string, PocketBaseClient>,
  instance?: string,
  access: "read" | "write" | "admin" = "read",
) {
  const name = instance ?? "default";
  const client = clients.get(name);
  if (!client) {
    throw new Error(
      `Unknown PocketBase instance "${name}". Configured instances: ${[...clients.keys()].join(", ")}.`,
    );
  }
  if (access === "admin" && client.config.mode !== "admin") {
    throw new Error(`This tool requires admin mode for instance "${name}".`);
  }
  if (access === "write" && client.config.mode === "readonly") {
    throw new Error(`Instance "${name}" is readonly; set its mode to write or admin.`);
  }
  return { name, client };
}

export async function auditedWrite(
  config: AppConfig,
  client: PocketBaseClient,
  instance: string,
  tool: string,
  args: unknown,
  operation: () => Promise<unknown>,
) {
  let result: unknown;
  try {
    result = await client.write(operation);
  } catch (error) {
    const message = errorMessage(error);
    try {
      await appendAudit(config.stateDir, { instance, tool, arguments: args, outcome: "failure" });
    } catch (auditError) {
      return toolError(`${message} Audit logging also failed: ${errorMessage(auditError)}`);
    }
    return toolError(message);
  }
  try {
    await appendAudit(config.stateDir, { instance, tool, arguments: args, outcome: "success" });
  } catch (error) {
    return toolError(`The operation succeeded, but its audit entry could not be saved: ${errorMessage(error)}`);
  }
  return toolResult(`${tool} succeeded (instance "${instance}")`, result);
}

/** Resolves an existing regular file that must live inside `root` (a realpath). */
export async function sourceFile(root: string, path: string) {
  const resolved = await realpath(isAbsolute(path) ? path : resolve(root, path));
  if (!isWithin(root, resolved)) throw new Error("Source path must resolve inside PB_MCP_DATA_DIR.");
  assertNotReserved(
    root,
    resolved,
    "Source path must not read from PocketBase reserved directories (pb_hooks, pb_migrations, pb_data).",
  );
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Source path is not a regular file.");
  return { resolved, size: info.size };
}

/**
 * Resolves the data directory root for an instance, isolating multi-instance setups
 * under `<PB_MCP_DATA_DIR>/instances/<name>` unless an explicit `instance.dataDir` is set.
 */
export async function instanceDataRoot(
  config: AppConfig,
  instanceName: string,
  missingMessage: string,
  createIfMissing = false,
): Promise<string> {
  const configured = config.instances[instanceName]?.dataDir;
  if (configured) {
    await mkdir(configured, { recursive: true });
    return realpath(configured);
  }
  if (!config.dataDir) throw new Error(missingMessage);
  if (Object.keys(config.instances).length > 1) {
    const scoped = join(config.dataDir, "instances", instanceName);
    await mkdir(scoped, { recursive: true });
    return realpath(scoped);
  }
  if (createIfMissing) {
    await mkdir(config.dataDir, { recursive: true });
  }
  return realpath(config.dataDir);
}

const SENSITIVE_AUTH_UPDATE_FIELDS = new Set([
  "password",
  "passwordconfirm",
  "oldpassword",
  "email",
  "emailvisibility",
  "verified",
  "tokenkey",
]);

/**
 * Returns true when updating an auth collection modifies credentials/email/verification
 * or targets `_superusers`.
 */
export function requiresAuthUpdateConfirmation(
  collection: { name: string; type?: string },
  data: Record<string, unknown>,
): boolean {
  if (collection.name === "_superusers") return true;
  if (collection.type !== "auth") return false;
  return Object.keys(data).some((key) =>
    SENSITIVE_AUTH_UPDATE_FIELDS.has(key.toLowerCase()),
  );
}
