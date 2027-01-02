import { McpServer } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { requireConfirmation } from "../safety/confirmation.js";
import { toolOutputSchema, toolResult } from "../util/output.js";
import {
  errorMessage,
  instanceClient,
  toolError,
  writeAnnotations,
} from "./shared.js";

const instanceInput = z.string().min(1).max(63).optional();
const httpMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const authModes = ["guest", "user", "superuser"] as const;

const BLOCKED_API_PREFIXES = [
  "/api/admins",
  "/api/backups",
  "/api/batch",
  "/api/collections",
  "/api/crons",
  "/api/files",
  "/api/health",
  "/api/logs",
  "/api/realtime",
  "/api/settings",
  "/api/sql",
  "/_",
] as const;

const FORBIDDEN_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "forwarded",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-http-method-override",
  "x-method-override",
  "x-real-ip",
]);

const SAFE_RESPONSE_HEADERS = [
  "content-type",
  "location",
  "cache-control",
  "x-request-id",
] as const;

const MAX_RESPONSE_BYTES = 200_000;

function decodePathPass(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error("Custom endpoint path contains invalid percent-encoding.");
  }
}

export function validateCustomPath(rawPath: string): {
  pathname: string;
  searchParams: URLSearchParams;
} {
  if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
    throw new Error("Custom endpoint path must be a relative path starting with '/'.");
  }
  if (/[\x00-\x1f\x7f\s\\@#]/.test(rawPath)) {
    throw new Error("Custom endpoint path contains disallowed characters.");
  }

  // Reject encoded slashes, backslashes, NULs, or dot-segment traversal before URL parsing.
  let decoded = rawPath;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decodePathPass(decoded);
    if (/[\x00-\x1f\x7f\\@]/.test(next)) {
      throw new Error("Custom endpoint path contains disallowed encoded characters.");
    }
    if (next === decoded) break;
    decoded = next;
  }

  const parsed = new URL(rawPath, "http://pb.local");
  if (parsed.origin !== "http://pb.local" || parsed.hash !== "") {
    throw new Error("Custom endpoint path must stay on the configured PocketBase origin.");
  }

  // Also check raw and decoded segments for traversal or encoded path separators.
  const rawPathOnly = rawPath.split("?")[0]!;
  const decodedPathOnly = decoded.split("?")[0]!;
  for (const candidate of [rawPathOnly, decodedPathOnly]) {
    if (/%2f|%5c|%00/i.test(candidate)) {
      throw new Error("Custom endpoint path must not contain encoded separators or NUL bytes.");
    }
    const segments = candidate.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === "..")) {
      throw new Error("Custom endpoint path must not contain dot traversal segments.");
    }
  }

  const normalizedDecoded = decodePathPass(parsed.pathname)
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "") || "/";
  const normalizedMultiDecoded = decodedPathOnly
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "") || "/";

  for (const candidate of [normalizedDecoded.toLowerCase(), normalizedMultiDecoded.toLowerCase()]) {
    for (const prefix of BLOCKED_API_PREFIXES) {
      if (candidate === prefix || candidate.startsWith(`${prefix}/`)) {
        throw new Error(
          `Built-in PocketBase route "${prefix}" is blocked in pb_custom_send; use the dedicated MCP tool instead.`,
        );
      }
    }
  }

  return {
    pathname: parsed.pathname,
    searchParams: parsed.searchParams,
  };
}

function validateHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(key)) {
      throw new Error(`Invalid header name "${key}".`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Header "${key}" contains disallowed control characters.`);
    }
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADER_NAMES.has(lower)) {
      throw new Error(`Header "${key}" cannot be overridden in pb_custom_send.`);
    }
    result[key] = value;
  }
  return result;
}

function buildTargetUrl(
  client: PocketBaseClient,
  pathname: string,
  pathSearchParams: URLSearchParams,
  query: Record<string, string | number | boolean | null> | undefined,
): string {
  const target = new URL(client.pb.buildURL(pathname));
  const baseOrigin = new URL(client.config.url).origin;
  if (target.origin !== baseOrigin) {
    throw new Error("Resolved custom URL origin does not match configured PocketBase instance.");
  }
  const merged = new URLSearchParams(pathSearchParams);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      merged.set(key, value === null ? "null" : String(value));
    }
  }
  const search = merged.toString();
  if (search) target.search = search;
  return target.toString();
}

async function readBoundedText(response: Response): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.byteLength > MAX_RESPONSE_BYTES) {
      const remaining = MAX_RESPONSE_BYTES - total;
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const combined = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

function scrubTokenValue(value: unknown, token: string | undefined): unknown {
  if (!token || token.length < 8) return value;
  if (typeof value === "string") {
    return value.includes(token) ? value.replaceAll(token, "[REDACTED]") : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubTokenValue(item, token));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, scrubTokenValue(v, token)]),
    );
  }
  return value;
}

function sanitizeCustomSendAuditArgs(
  rawPath: string,
  method: string,
  query: Record<string, string | number | boolean | null> | undefined,
  headerNames: string[] | undefined,
  body: unknown,
  authAs: string,
  asUser: { collection: string; id: string } | undefined,
) {
  const [pathOnly, rawQuery] = rawPath.split("?");
  const queryKeys = new Set<string>(Object.keys(query ?? {}));
  if (rawQuery) {
    for (const key of new URLSearchParams(rawQuery).keys()) {
      queryKeys.add(key);
    }
  }
  const bodySummary = body === undefined
    ? undefined
    : typeof body === "string"
      ? {
          type: "string",
          length: body.length,
          sha256: createHash("sha256").update(body, "utf8").digest("hex"),
        }
      : body;
  return {
    path: pathOnly,
    method,
    ...(queryKeys.size > 0 ? { queryKeys: [...queryKeys].sort() } : {}),
    headerNames,
    ...(bodySummary !== undefined ? { body: bodySummary } : {}),
    authAs,
    asUser,
  };
}

export function registerCustomSendTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (!config.toolsets.includes("dev")) return;

  server.registerTool(
    "pb_custom_send",
    {
      description:
        "Call a custom PocketBase endpoint (Go routerAdd/se.Router or pb_hooks routes) with optional guest, impersonated user, or superuser auth. Built-in /api/* and /_ routes are blocked; mutating methods require confirmation.",
      inputSchema: z
        .object({
          instance: instanceInput,
          path: z.string().min(1).max(2048),
          method: z.enum(httpMethods).default("GET"),
          query: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
            .optional(),
          headers: z.record(z.string(), z.string().max(4096)).optional(),
          body: z.unknown().optional(),
          authAs: z.enum(authModes).default("guest"),
          asUser: z
            .object({
              collection: z.string().min(1).max(255),
              id: z.string().min(1).max(255),
            })
            .optional(),
          dry_run: z.boolean().default(false),
          confirm_token: z.string().min(1).max(4096).optional(),
        })
        .refine(({ authAs, asUser }) => (authAs === "user") === (asUser !== undefined), {
          message: "asUser is required if and only if authAs is \"user\".",
          path: ["asUser"],
        })
        .refine(({ method, body }) => body === undefined || (method !== "GET" && method !== "HEAD"), {
          message: "GET and HEAD requests must not include a body.",
          path: ["body"],
        }),
      outputSchema: toolOutputSchema,
      annotations: writeAnnotations,
    },
    async ({ instance, path, method, query, headers, body, authAs, asUser, dry_run, confirm_token }) => {
      const isMutation = method !== "GET" && method !== "HEAD";
      const requiredAccess = authAs === "superuser"
        ? "admin"
        : authAs === "user" || isMutation
          ? "write"
          : "read";

      const headerNames = headers ? Object.keys(headers) : undefined;
      const auditArgs = sanitizeCustomSendAuditArgs(path, method, query, headerNames, body, authAs, asUser);

      try {
        const { name, client } = instanceClient(clients, instance, requiredAccess);

        const { pathname, searchParams } = validateCustomPath(path);
        const safeHeaders = validateHeaders(headers);
        const targetUrl = buildTargetUrl(client, pathname, searchParams, query);
        const pathWithQuery = new URL(targetUrl).pathname + new URL(targetUrl).search;

        if (dry_run) {
          return toolResult("Custom endpoint dry run", {
            action: "custom-send",
            instance: name,
            method,
            path: pathWithQuery,
            authAs,
            asUser: asUser ?? null,
            hasBody: body !== undefined,
            wouldMutate: isMutation,
          });
        }

        if (isMutation) {
          const pending = await requireConfirmation({
            stateDir: config.stateDir,
            secret: config.confirmationSecret,
            token: confirm_token,
            instance: name,
            action: "pb_custom_send",
            args: { method, path: pathWithQuery, headers: safeHeaders, body: body ?? null, authAs, asUser: asUser ?? null },
            preview: { method, path: pathWithQuery, authAs, asUser: asUser ?? null, hasBody: body !== undefined },
            message: "Custom endpoint mutation preview; call again with confirm_token.",
          });
          if (pending) return pending;
        } else if (confirm_token) {
          throw new Error("confirm_token is only accepted for mutating requests (POST, PUT, PATCH, DELETE).");
        }

        const requestHeaders: Record<string, string> = { ...safeHeaders };
        let serializedBody: string | undefined;
        if (body !== undefined) {
          if (typeof body === "string") {
            serializedBody = body;
            if (!Object.keys(requestHeaders).some((k) => k.toLowerCase() === "content-type")) {
              requestHeaders["content-type"] = "text/plain; charset=utf-8";
            }
          } else {
            serializedBody = JSON.stringify(body);
            if (!Object.keys(requestHeaders).some((k) => k.toLowerCase() === "content-type")) {
              requestHeaders["content-type"] = "application/json";
            }
          }
        }

        const timeoutMs = isMutation ? 600_000 : 30_000;
        let sentAuthToken: string | undefined;
        const executeFetch = async (authToken?: string): Promise<Response> => {
          sentAuthToken = authToken;
          const headersWithAuth = authToken
            ? { ...requestHeaders, authorization: authToken }
            : requestHeaders;
          return fetch(targetUrl, {
            method,
            headers: headersWithAuth,
            ...(serializedBody !== undefined ? { body: serializedBody } : {}),
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          });
        };

        let response: Response;
        try {
          if (authAs === "superuser") {
            await client.ensureAuthentication();
            response = await executeFetch(client.pb.authStore.token || undefined);
            if (response.status === 401 && client.config.email && client.config.password) {
              client.pb.authStore.clear();
              await client.ensureAuthentication();
              response = await executeFetch(client.pb.authStore.token || undefined);
            }
          } else if (authAs === "user") {
            const users = await client.read(() => client.pb.collections.getOne(asUser!.collection));
            if (users.type !== "auth") {
              throw new Error(`Collection "${asUser!.collection}" is not an auth collection.`);
            }
            if (users.name === "_superusers") {
              throw new Error("asUser cannot be a superuser.");
            }
            const impersonated = (await client.read(() =>
              client.pb.collection(users.name).impersonate(asUser!.id, 60)))
              .autoAuthRefresh(false);
            try {
              response = await executeFetch(impersonated.authStore.token);
            } finally {
              impersonated.authStore.clear();
            }
          } else {
            response = await executeFetch();
          }
        } catch (error) {
          const message = errorMessage(error);
          try {
            await appendAudit(config.stateDir, {
              instance: name,
              tool: "pb_custom_send",
              arguments: auditArgs,
              outcome: "failure",
            });
          } catch (auditError) {
            return toolError(`${message} Audit logging also failed: ${errorMessage(auditError)}`);
          }
          return toolError(message);
        }

        const { text: rawBody, truncated: bodyTruncated } = await readBoundedText(response);
        const contentType = response.headers.get("content-type") ?? "";
        let parsedBody: unknown = rawBody;
        if (rawBody.length === 0) {
          parsedBody = null;
        } else if (contentType.toLowerCase().includes("application/json")) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = rawBody;
          }
        }

        const responseHeaders: Record<string, string> = {};
        for (const headerName of SAFE_RESPONSE_HEADERS) {
          const value = response.headers.get(headerName);
          if (value !== null) {
            const scrubbed = scrubTokenValue(value, sentAuthToken);
            if (typeof scrubbed === "string") responseHeaders[headerName] = scrubbed;
          }
        }

        const safeParsedBody = scrubTokenValue(parsedBody, sentAuthToken);

        await appendAudit(config.stateDir, {
          instance: name,
          tool: "pb_custom_send",
          arguments: auditArgs,
          outcome: response.ok ? "success" : "failure",
        });

        return toolResult(
          `Custom endpoint ${method} ${pathWithQuery} -> HTTP ${response.status} (instance "${name}")`,
          {
            method,
            path: pathWithQuery,
            authAs,
            status: response.status,
            ok: response.ok,
            headers: responseHeaders,
            body: safeParsedBody,
            bodyTruncated,
          },
        );
      } catch (error) {
        return toolError(errorMessage(error));
      }
    },
  );
}
