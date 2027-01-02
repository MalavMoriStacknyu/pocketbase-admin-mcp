import { mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { assertNotReserved, hasReservedSegment, isWithin } from "../util/paths.js";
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
  options?: { preserveKeys?: ReadonlySet<string> },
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
  return toolResult(`${tool} succeeded (instance "${instance}")`, result, options);
}

/** Resolves an existing regular file that must live inside `root` (a realpath). */
export async function sourceFile(root: string, path: string) {
  const reservedMessage =
    "Source path must not read from PocketBase reserved directories (pb_hooks, pb_migrations, pb_data).";
  if (hasReservedSegment(root)) {
    throw new Error(reservedMessage);
  }
  const resolved = await realpath(isAbsolute(path) ? path : resolve(root, path));
  if (!isWithin(root, resolved)) throw new Error("Source path must resolve inside PB_MCP_DATA_DIR.");
  assertNotReserved(root, resolved, reservedMessage);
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

export const DEFAULT_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS = 5;

function sanitizeDownloadErrorMessage(message: string): string {
  return message.replace(/([?&]token=)[^&\s]+/gi, "$1[REDACTED]");
}

function isPrivateOrLocalIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isBlockedRedirectHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized === "::" ||
    normalized === "::1"
  ) {
    return true;
  }
  if (isPrivateOrLocalIPv4(normalized)) return true;
  if (normalized.startsWith("::ffff:")) {
    const v4 = normalized.slice("::ffff:".length);
    if (isPrivateOrLocalIPv4(v4)) return true;
  }
  return /^f[cd][0-9a-f]{2}:/i.test(normalized) || /^fe[89ab][0-9a-f]:/i.test(normalized);
}

/**
 * Downloads a PocketBase file or backup stream with bounded redirects, SSRF host
 * validation, token-scrubbed errors, and a maximum byte limit.
 */
export async function safeDownloadStream(
  initialUrl: string,
  instanceUrl: string,
  label: "file" | "backup",
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
): Promise<AsyncIterable<Uint8Array> | Uint8Array> {
  const baseOrigin = new URL(instanceUrl).origin;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await fetch(currentUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(600_000),
      });
    } catch (error) {
      throw new Error(sanitizeDownloadErrorMessage(errorMessage(error)));
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`PocketBase ${label} download returned redirect HTTP ${response.status} without Location.`);
      }
      if (hop === MAX_DOWNLOAD_REDIRECTS) {
        throw new Error(`PocketBase ${label} download exceeded maximum redirects.`);
      }
      const nextUrl = new URL(location, currentUrl);
      const sameOrigin = nextUrl.origin === baseOrigin;
      const safeExternalHttps = nextUrl.protocol === "https:" && !isBlockedRedirectHost(nextUrl.hostname);
      if (!sameOrigin && !safeExternalHttps) {
        throw new Error(
          `PocketBase ${label} download blocked unsafe redirect to ${nextUrl.origin}.`,
        );
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`PocketBase ${label} download returned HTTP ${response.status}.`);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const expectedBytes = Number(contentLengthHeader);
      if (Number.isFinite(expectedBytes) && expectedBytes > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`PocketBase ${label} download exceeds the ${maxBytes}-byte limit.`);
      }
    }

    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    return {
      async *[Symbol.asyncIterator]() {
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => undefined);
              throw new Error(`PocketBase ${label} download exceeds the ${maxBytes}-byte limit.`);
            }
            yield value;
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw new Error(sanitizeDownloadErrorMessage(errorMessage(error)));
        }
      },
    };
  }

  throw new Error(`PocketBase ${label} download exceeded maximum redirects.`);
}
