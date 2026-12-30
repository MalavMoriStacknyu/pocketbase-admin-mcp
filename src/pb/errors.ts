import { ClientResponseError } from "pocketbase";

export type AuthMethod = "none" | "password" | "token";

export function getStatus(error: unknown): number | undefined {
  return error instanceof ClientResponseError ? error.status : undefined;
}

export function getMfaId(error: unknown): string | undefined {
  if (!(error instanceof ClientResponseError) || error.status !== 401) {
    return undefined;
  }
  const mfaId = error.response.mfaId;
  return typeof mfaId === "string" ? mfaId : undefined;
}

export function pocketBaseErrorMessage(
  error: unknown,
  url: string,
  authMethod: AuthMethod,
): string {
  if (!(error instanceof ClientResponseError)) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return `PocketBase request to ${url} timed out. A write may still have happened; check before retrying.`;
    }
    return `PocketBase request to ${url} failed: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  const status = error.status;
  if (error.isAbort || (error.originalError as { name?: string } | null)?.name === "TimeoutError") {
    return `PocketBase request to ${url} timed out. A write may still have happened; check before retrying.`;
  }
  if (status === 0) {
    return `Could not reach PocketBase at ${url}. Check that the server is running and the URL is correct.`;
  }
  if (status === 400) {
    const fieldErrors = error.response.data;
    if (fieldErrors && typeof fieldErrors === "object") {
      const details = Object.entries(fieldErrors)
        .map(([field, detail]) => {
          const message = detail && typeof detail === "object" && "message" in detail
            ? String(detail.message)
            : JSON.stringify(detail);
          return `${field}: ${message}`;
        })
        .join("; ");
      if (details) {
        return `PocketBase returned HTTP 400: ${details}. Correct the reported fields and retry.`;
      }
    }
  }
  if (status === 401) {
    if (getMfaId(error)) {
      return "PocketBase requires MFA for PB_EMAIL/PB_PASSWORD login. Do not retry password login; configure a superuser token instead.";
    }
    if (authMethod === "token") {
      return "PocketBase returned HTTP 401 and rejected PB_TOKEN (it may be expired or revoked). Create a new superuser impersonate token and update PB_TOKEN.";
    }
    if (authMethod === "password") {
      return "PocketBase returned HTTP 401 and rejected PB_EMAIL/PB_PASSWORD. Check the superuser credentials and authentication settings.";
    }
    return "PocketBase returned HTTP 401. Check authentication and provide a valid superuser token or password login.";
  }
  if (status === 403) {
    return `PocketBase returned HTTP 403 for ${url}. The configured account is not permitted to perform this operation.`;
  }
  if (status === 404) {
    return `PocketBase returned HTTP 404 for ${url}. Check that the endpoint and collection names are correct.`;
  }
  if (status === 429) {
    return "PocketBase returned HTTP 429 (rate limited). Retry after a short delay.";
  }
  return `PocketBase returned HTTP ${status}: ${error.message}`;
}
