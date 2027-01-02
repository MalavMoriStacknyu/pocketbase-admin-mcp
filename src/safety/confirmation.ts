import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { toolResult } from "../util/output.js";

const confirmationLifetimeMs = 5 * 60 * 1000;

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function argumentHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

interface ConfirmationClaims {
  instance: string;
  action: string;
  argumentsHash: string;
  previewHash: string;
  expiresAt: number;
  nonce: string;
}

function signature(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

export function createConfirmation(
  secret: string | undefined,
  instance: string,
  action: string,
  args: unknown,
  preview: unknown,
): string {
  if (!secret) {
    throw new Error(
      "Delete confirmation requires PB_MCP_CONFIRMATION_SECRET (at least 32 characters).",
    );
  }
  const claims: ConfirmationClaims = {
    instance,
    action,
    argumentsHash: argumentHash(args),
    previewHash: argumentHash(preview),
    expiresAt: Date.now() + confirmationLifetimeMs,
    nonce: randomBytes(24).toString("hex"),
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${signature(secret, payload).toString("base64url")}`;
}

export async function consumeConfirmation(
  stateDir: string,
  secret: string | undefined,
  token: string,
  instance: string,
  action: string,
  args: unknown,
  preview: unknown,
): Promise<void> {
  if (!secret) {
    throw new Error(
      "Delete confirmation requires PB_MCP_CONFIRMATION_SECRET (at least 32 characters).",
    );
  }
  const [payload, encodedSignature, extra] = token.split(".");
  if (!payload || !encodedSignature || extra !== undefined) {
    throw new Error("Invalid confirmation token.");
  }
  let payloadBuffer: Buffer;
  try {
    payloadBuffer = Buffer.from(payload, "base64url");
  } catch {
    throw new Error("Invalid confirmation token.");
  }
  if (payloadBuffer.toString("base64url") !== payload) {
    throw new Error("Invalid confirmation token.");
  }

  const suppliedSignature = Buffer.from(encodedSignature, "base64url");
  if (suppliedSignature.toString("base64url") !== encodedSignature) {
    throw new Error("Invalid confirmation token.");
  }
  const expectedSignature = signature(secret, payload);
  if (
    suppliedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  ) {
    throw new Error("Invalid confirmation token.");
  }

  let claims: ConfirmationClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as ConfirmationClaims;
  } catch {
    throw new Error("Invalid confirmation token.");
  }
  if (
    typeof claims.instance !== "string" ||
    typeof claims.action !== "string" ||
    typeof claims.argumentsHash !== "string" ||
    typeof claims.previewHash !== "string" ||
    typeof claims.expiresAt !== "number" ||
    typeof claims.nonce !== "string" ||
    !/^[a-f0-9]{48}$/.test(claims.nonce)
  ) {
    throw new Error("Invalid confirmation token.");
  }
  if (claims.expiresAt <= Date.now()) {
    throw new Error("Confirmation token expired; request a fresh preview.");
  }
  if (
    claims.instance !== instance ||
    claims.action !== action ||
    claims.argumentsHash !== argumentHash(args) ||
    claims.previewHash !== argumentHash(preview)
  ) {
    throw new Error("Confirmation token does not match these arguments and preview.");
  }

  const usedDirectory = join(stateDir, "used-confirmations");
  await mkdir(usedDirectory, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  await chmod(usedDirectory, 0o700);
  try {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const name of await readdir(usedDirectory)) {
      if (!name.endsWith(".used")) continue;
      const path = join(usedDirectory, name);
      try {
        const info = await stat(path);
        if (info.mtimeMs < cutoff) await unlink(path);
      } catch {
        // A concurrent consumer may remove the nonce; it is already unusable.
      }
    }
  } catch {
    // State cleanup is best-effort and must not bypass the nonce check.
  }
  try {
    const handle = await open(join(usedDirectory, `${claims.nonce}.used`), "wx", 0o600);
    await handle.close();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error("Confirmation token has already been used.");
    }
    throw error;
  }
}

/**
 * Returns a preview response with a one-time `confirm_token` when `token` is absent,
 * or verifies and consumes `token` when present.
 */
export async function requireConfirmation(params: {
  stateDir: string;
  secret: string | undefined;
  token: string | undefined;
  instance: string;
  action: string;
  args: unknown;
  preview: Record<string, unknown>;
  message: string;
  extra?: Record<string, unknown>;
}): Promise<ReturnType<typeof toolResult> | undefined> {
  if (!params.token) {
    return toolResult(params.message, {
      action: "preview",
      ...params.preview,
      confirm_token: createConfirmation(
        params.secret,
        params.instance,
        params.action,
        params.args,
        params.preview,
      ),
      ...params.extra,
    });
  }
  await consumeConfirmation(
    params.stateDir,
    params.secret,
    params.token,
    params.instance,
    params.action,
    params.args,
    params.preview,
  );
  return undefined;
}
