import { McpServer } from "@modelcontextprotocol/server";
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import PocketBase from "pocketbase";
import * as z from "zod/v4";
import type { AppConfig } from "../config.js";
import { PocketBaseClient } from "../pb/client.js";
import { appendAudit } from "../safety/audit.js";
import { consumeConfirmation, createConfirmation } from "../safety/confirmation.js";
import { toolOutputSchema, toolResult } from "../util/output.js";
import { isWithin, prepareWritePath } from "../util/paths.js";
import { publicRuleFields } from "../util/rules.js";

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
const destructiveAnnotations = {
  ...writeAnnotations,
  destructiveHint: true,
} as const;

const instanceInput = z.string().min(1).max(63).optional();
const collectionInput = z.string().min(1).max(255);
const recordDataInput = z.record(z.string(), z.unknown());

function toolError(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function instanceClient(
  clients: Map<string, PocketBaseClient>,
  instance?: string,
  access: "read" | "write" | "admin" = "write",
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

async function auditedWrite(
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
    return toolError(`The write succeeded, but its audit entry could not be saved: ${errorMessage(error)}`);
  }
  return toolResult(`${tool} succeeded (instance "${instance}")`, result);
}

async function authCollection(client: PocketBaseClient, collectionName: string) {
  const collection = await client.read(() => client.pb.collections.getOne(collectionName));
  if (collection.type !== "auth") {
    throw new Error(`Collection "${collectionName}" is not an auth collection.`);
  }
  if (collection.name === "_superusers" && client.config.mode !== "admin") {
    throw new Error(`Managing "_superusers" requires admin mode.`);
  }
  return collection;
}

async function allowedRoot(config: AppConfig): Promise<string> {
  if (!config.dataDir) {
    throw new Error("PB_MCP_DATA_DIR is required for local file upload and download.");
  }
  return realpath(config.dataDir);
}

async function readAllowedFile(config: AppConfig, path: string): Promise<{ root: string; resolved: string; file: Buffer }> {
  const root = await allowedRoot(config);
  const resolved = await realpath(isAbsolute(path) ? path : resolve(root, path));
  if (!isWithin(root, resolved)) {
    throw new Error("Source path must resolve inside PB_MCP_DATA_DIR.");
  }
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Source path is not a regular file.");
  return { root, resolved, file: await readFile(resolved) };
}

async function writeAllowedFile(config: AppConfig, path: string, contents: Uint8Array): Promise<string> {
  const root = await allowedRoot(config);
  const resolved = await prepareWritePath(root, path, "Destination must resolve inside PB_MCP_DATA_DIR.");
  const handle = await open(
    resolved,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
  return await realpath(resolved);
}

function broadWriteRule(collection: Record<string, unknown>): string[] {
  return ["createRule", "updateRule", "deleteRule"]
    .filter((key) => collection[key] === "")
    .map((key) => key);
}

export function registerAuthRulesFileTools(
  server: McpServer,
  config: AppConfig,
  clients: Map<string, PocketBaseClient>,
): void {
  if (config.toolsets.includes("auth")) {
    server.registerTool(
      "pb_oauth2_providers_list",
      {
        description: "List configurable PocketBase OAuth2 providers and their enabled state.",
        inputSchema: z.object({ instance: instanceInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const providers = await client.read(() =>
            client.pb.collections.getAllOAuth2Providers());
          return toolResult(`OAuth2 providers (instance "${name}")`, providers);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_auth_methods",
      {
        description: "List enabled authentication methods for an auth collection.",
        inputSchema: z.object({ instance: instanceInput, collection: collectionInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          await authCollection(client, collection);
          const result = await client.read(() =>
            client.pb.collection(collection).listAuthMethods());
          return toolResult(`Auth methods (instance "${name}")`, result);
        } catch (error) {
          return toolError(errorMessage(error));
               }
      },
    );

    server.registerTool(
      "pb_user_create",
      {
        description: "Create an auth-record user. Write mode is allowed except for _superusers.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          data: recordDataInput,
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, data }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          return auditedWrite(config, client, name, "pb_user_create", { collection, data }, () =>
            client.pb.collection(resolved.name).create(data));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_update",
      {
        description: "Update an auth-record user. Write mode is allowed except for _superusers.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          data: recordDataInput,
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, id, data }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          return auditedWrite(config, client, name, "pb_user_update", { collection, id, data }, () =>
            client.pb.collection(resolved.name).update(id, data));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_request_verification",
      {
        description: "Send a verification email for an auth collection.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          email: z.string().email(),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, email }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          await authCollection(client, collection);
          return auditedWrite(config, client, name, "pb_user_request_verification", { collection, email }, () =>
            client.pb.collection(collection).requestVerification(email));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_request_password_reset",
      {
        description: "Send a password-reset email for an auth collection.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          email: z.string().email(),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, email }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          await authCollection(client, collection);
          return auditedWrite(config, client, name, "pb_user_request_password_reset", { collection, email }, () =>
            client.pb.collection(collection).requestPasswordReset(email));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_confirm_verification",
      {
        description: "Confirm an auth-record email verification token. Requires write/admin mode and confirmation.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          verificationToken: z.string().min(1).max(4096),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, verificationToken, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          const args = { collection: resolved.name, verificationToken };
          const preview = { collection: resolved.name };
          if (!confirm_token) {
            return toolResult("Email verification confirmation preview.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_user_confirm_verification",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_user_confirm_verification",
            args,
            preview,
          );
          return auditedWrite(
            config,
            client,
            name,
            "pb_user_confirm_verification",
            args,
            () => client.pb.collection(resolved.name).confirmVerification(verificationToken),
          );
        } catch (error) {
          return toolError(errorMessage(error));
 }
      },
    );

    server.registerTool(
      "pb_user_confirm_password_reset",
      {
        description: "Confirm a password-reset token and set a new password. Requires write/admin mode and confirmation.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          passwordResetToken: z.string().min(1).max(4096),
          password: z.string().min(8).max(4096),
          passwordConfirm: z.string().min(8).max(4096),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, passwordResetToken, password, passwordConfirm, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          if (password !== passwordConfirm) {
            throw new Error("password and passwordConfirm must match.");
          }
          const args = { collection: resolved.name, passwordResetToken, password, passwordConfirm };
          const preview = { collection: resolved.name };
          if (!confirm_token) {
            return toolResult("Password reset preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_user_confirm_password_reset",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_user_confirm_password_reset",
            args,
            preview,
          );
          return auditedWrite(
            config,
            client,
            name,
            "pb_user_confirm_password_reset",
            args,
            () => client.pb.collection(resolved.name).confirmPasswordReset(
              passwordResetToken,
              password,
              passwordConfirm,
            ),
          );
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_confirm_email_change",
      {
        description: "Confirm an auth-record email-change token. Requires write/admin mode and confirmation.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          emailChangeToken: z.string().min(1).max(4096),
          password: z.string().min(8).max(4096),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, emailChangeToken, password, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          const args = { collection: resolved.name, emailChangeToken, password };
          const preview = { collection: resolved.name };
          if (!confirm_token) {
            return toolResult("Email-change confirmation preview.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_user_confirm_email_change",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_user_confirm_email_change",
            args,
            preview,
          );
          return auditedWrite(
            config,
            client,
            name,
            "pb_user_confirm_email_change",
            args,
            () => client.pb.collection(resolved.name).confirmEmailChange(emailChangeToken, password),
          );
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_request_email_change",
      {
        description: "Impersonate one auth user briefly and request an email change. Admin mode only; never returns the impersonation token.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          newEmail: z.string().email(),
          duration: z.number().int().min(60).max(300).default(60),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, id, newEmail, duration }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "admin");
          const resolved = await authCollection(client, collection);
          if (resolved.name === "_superusers") throw new Error("Email-change requests cannot target _superusers.");
          const impersonated = await client.write(() =>
            client.pb.collection(resolved.name).impersonate(id, duration));
          const result = await client.write(() =>
            impersonated.collection(resolved.name).requestEmailChange(newEmail));
          await appendAudit(config.stateDir, {
            instance: name,
            tool: "pb_user_request_email_change",
            arguments: { collection, id, newEmail },
            outcome: "success",
          });
          return toolResult("Email-change request sent", result);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_request_otp",
      {
        description: "Send a one-time password to an auth collection email. The returned otpId is needed for the next step.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          email: z.string().email(),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, email }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          return auditedWrite(
            config,
            client,
            name,
            "pb_user_request_otp",
            { collection: resolved.name, email },
            () => client.pb.collection(resolved.name).requestOTP(email),
          );
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_auth_otp",
      {
        description: "Authenticate with an otpId and OTP password. Confirmation is required; the auth token is never returned.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          otpId: z.string().min(1).max(4096),
          password: z.string().min(1).max(4096),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, otpId, password, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection);
          const args = { collection: resolved.name, otpId, password };
          const preview = { collection: resolved.name };
          if (!confirm_token) {
            return toolResult("OTP authentication preview.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_user_auth_otp",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_user_auth_otp",
            args,
            preview,
          );
          // A throwaway client: the SDK stores the user's token on whichever client logs in.
          const result = await client.write(() =>
            new PocketBase(client.config.url).collection(resolved.name).authWithOTP(otpId, password));
          await appendAudit(config.stateDir, {
            instance: name,
            tool: "pb_user_auth_otp",
            arguments: { collection: resolved.name, otpId, password },
            outcome: "success",
          });
          const record = result.record as { id?: string } | undefined;
          return toolResult("OTP authentication succeeded", {
            authenticated: true,
            recordId: record?.id ?? null,
            credentialReturned: false,
          });
        } catch (error) {
          try {
            await appendAudit(config.stateDir, {
              instance: instance ?? "default",
              tool: "pb_user_auth_otp",
              arguments: { collection, otpId, password },
              outcome: "failure",
            });
          } catch {
            // Preserve the original authentication error.
          }
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_auth_refresh",
      {
        description: "Refresh an auth collection token internally and return only the record identity and validity.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput.optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const resolved = await authCollection(client, collection ?? "_superusers");
          const result = await client.read(() =>
            client.pb.collection(resolved.name).authRefresh());
          const record = result.record as { id?: string } | undefined;
          return toolResult(`Auth refresh (instance "${name}")`, {
            collection: resolved.name,
            recordId: record?.id ?? null,
            valid: client.pb.authStore.isValid,
            credentialReturned: false,
          });
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_user_impersonate",
      {
        description: "Admin-only short-lived impersonation for a non-_superusers auth user. Confirmation is required and the generated token is returned only once.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          duration: z.number().int().min(60).max(300).default(60),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, id, duration, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "admin");
          const resolved = await authCollection(client, collection);
          if (resolved.name === "_superusers") throw new Error("Impersonation never targets _superusers.");
          const args = { collection: resolved.name, id, duration };
          const preview = { collection: resolved.name, id, durationSeconds: duration };
          if (!confirm_token) {
            return toolResult("Impersonation preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_user_impersonate",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_user_impersonate",
            args,
            preview,
          );
          const impersonated = await client.write(() =>
            client.pb.collection(resolved.name).impersonate(id, duration));
          await appendAudit(config.stateDir, {
            instance: name,
            tool: "pb_user_impersonate",
            arguments: { collection: resolved.name, id, duration },
            outcome: "success",
          });
          return {
            content: [{
              type: "text" as const,
              text: "Short-lived impersonation token created. Return this token only to the authorized MCP client; it is deliberately not redacted.",
            }],
            structuredContent: {
              summary: "Short-lived impersonation token created",
              data: {
                token: impersonated.authStore.token,
                expires: impersonated.authStore.isValid ? "valid for configured duration" : "invalid",
              },
              truncated: false,
              truncationNotice: null,
              untrustedDataNotice: "This is an access credential; do not log or expose it.",
            },
          };
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_external_auths_list",
      {
        description: "List linked external OAuth accounts, optionally for one auth record.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput.optional(),
          recordId: z.string().min(1).max(255).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, recordId }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const filters: string[] = [];
          if (recordId) filters.push(client.pb.filter("recordRef = {:recordId}", { recordId }));
          if (collection) {
            const resolved = await client.read(() => client.pb.collections.getOne(collection));
            filters.push(client.pb.filter("collectionRef = {:id}", { id: resolved.id }));
          }
          const records = await client.read(() =>
            client.pb.collection("_externalAuths").getFullList(
              filters.length > 0 ? { filter: filters.join(" && ") } : {},
            ));
          return toolResult(`External auth links (instance "${name}")`, records);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_external_auth_unlink",
      {
        description: "Delete one external-auth link by external-auth record ID. Requires write/admin mode and confirmation.",
        inputSchema: z.object({
          instance: instanceInput,
          id: z.string().min(1).max(255),
          dry_run: z.boolean().default(false),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, id, dry_run, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "admin");
          const link = await client.read(() =>
            client.pb.collection("_externalAuths").getOne(id));
          const preview = {
            id,
            provider: typeof link.provider === "string" ? link.provider : null,
            providerId: typeof link.providerId === "string" ? link.providerId : null,
          };
          if (dry_run) {
            return toolResult("External auth unlink dry run", { action: "unlink", preview, wouldMutate: true });
          }
          if (!confirm_token) {
            return toolResult("External auth unlink preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_external_auth_unlink",
                { id },
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_external_auth_unlink",
            { id },
            preview,
          );
          return auditedWrite(config, client, name, "pb_external_auth_unlink", { id }, () =>
            client.pb.collection("_externalAuths").delete(id));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );
  }

  if (config.toolsets.includes("rules")) {
    server.registerTool(
      "pb_rules_get",
      {
        description: "Get list/view/create/update/delete/manage/auth rules for a collection.",
        inputSchema: z.object({ instance: instanceInput, collection: collectionInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const result = await client.read(() =>
            client.pb.collections.getOne(collection));
          return toolResult(`Rules (instance "${name}")`, {
            collection: result.name,
            listRule: result.listRule,
            viewRule: result.viewRule,
            createRule: result.createRule,
            updateRule: result.updateRule,
            deleteRule: result.deleteRule,
            authRule: "authRule" in result ? result.authRule : undefined,
            manageRule: "manageRule" in result ? result.manageRule : undefined,
          });
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_rules_set",
      {
        description: "Set collection API rules. null means superusers only; an empty string means public access.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          rules: z.object({
            listRule: z.string().nullable().optional(),
            viewRule: z.string().nullable().optional(),
            createRule: z.string().nullable().optional(),
            updateRule: z.string().nullable().optional(),
            deleteRule: z.string().nullable().optional(),
            authRule: z.string().nullable().optional(),
            manageRule: z.string().nullable().optional(),
          }),
          dry_run: z.boolean().default(false),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, rules, dry_run, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "admin");
          const existing = await client.read(() =>
            client.pb.collections.getOne(collection));
          const body = { ...existing, ...rules };
          // SAFETY: SDK models are plain JSON objects.
          const previousPublic = publicRuleFields(existing as unknown as Record<string, unknown>);
          const requestedPublic = publicRuleFields(body);
          const publicExposureChanged =
            previousPublic.join(",") !== requestedPublic.join(",");
          if (dry_run) {
            return toolResult("Rules update dry run", {
              action: "set-rules",
              collection,
              previousPublic,
              requestedPublic,
              publicExposureChanged,
              wouldMutate: true,
            });
          }
          if (publicExposureChanged) {
            const args = { collection, rules };
            const preview = { collection, previousPublic, requestedPublic };
            if (!confirm_token) {
              return toolResult("Public rules change preview; call again with confirm_token.", {
                action: "preview",
                ...preview,
                confirm_token: createConfirmation(
                  config.confirmationSecret,
                  name,
                  "pb_rules_set",
                  args,
                  preview,
                ),
              });
            }
            await consumeConfirmation(
              config.stateDir,
              config.confirmationSecret,
              confirm_token,
              name,
              "pb_rules_set",
              args,
              preview,
            );
          } else if (confirm_token) {
            throw new Error("confirm_token is only accepted for public rules changes.");
          }
          return auditedWrite(config, client, name, "pb_rules_set", { collection, rules }, () =>
            client.pb.collections.update(existing.id, body));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_rules_audit",
      {
        description: "Audit collections for public write rules and exposed personal/auth data.",
        inputSchema: z.object({ instance: instanceInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const collections = await client.read(() =>
            client.pb.collections.getFullList({ sort: "name" }));
          const findings = collections.map((collection) => {
            // SAFETY: SDK models are plain JSON objects.
            const record = collection as unknown as Record<string, unknown>;
            return {
              collection: collection.name,
              publicWriteRules: broadWriteRule(record),
              publicListRule: record.listRule === "",
              publicViewRule: record.viewRule === "",
              authCollection: collection.type === "auth",
            };
          }).filter((finding) =>
            finding.publicWriteRules.length > 0 ||
            finding.publicListRule ||
            finding.publicViewRule ||
            finding.authCollection);
          return toolResult(`Rules audit (instance "${name}")`, findings);
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_rules_test",
      {
        description: "Test one collection action on a record as a guest, or as the auth record given in asUser. Write actions require allowMutations and are not permitted to target _superusers.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          action: z.enum(["list", "view", "create", "update", "delete"]),
          recordId: z.string().min(1).max(255).optional()
            .describe("Record to view, update, or delete."),
          asUser: z.object({ collection: collectionInput, id: z.string().min(1).max(255) }).optional()
            .describe("Auth record to act as; omit to test as a guest."),
          data: recordDataInput.optional(),
          allowMutations: z.boolean().default(false),
        }),
        outputSchema: toolOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ instance, collection, action, recordId, asUser, data, allowMutations }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const target = await client.read(() => client.pb.collections.getOne(collection));
          if (target.name === "_superusers") throw new Error("pb_rules_test cannot target _superusers.");
          if (["create", "update", "delete"].includes(action) && !allowMutations) {
            throw new Error("Write-rule tests require allowMutations:true for a disposable instance.");
          }
          if (["create", "update", "delete"].includes(action) &&
              client.config.disposable !== true) {
            throw new Error("Write-rule tests require a disposable instance; set disposable:true in PB_MCP_CONFIG for named instances or PB_MCP_DISPOSABLE=true for the default instance.");
          }

          if (action === "list" && recordId) {
            throw new Error("list takes no recordId; use asUser to choose who is listing.");
          }
          let testClient: PocketBase;
          if (asUser) {
            const users = await authCollection(client, asUser.collection);
            if (users.name === "_superusers") throw new Error("asUser cannot be a superuser.");
            testClient = await client.read(() =>
              client.pb.collection(users.name).impersonate(asUser.id, 60));
          } else {
            testClient = new PocketBase(client.config.url);
          }

          let allowed = true;
          let status = 200;
          let result: unknown;
          try {
            if (action === "list") {
              const list = await testClient.collection(collection).getList(1, 10);
              result = list;
              // A failing list rule returns 200 with no items.
              if (list.totalItems === 0) {
                const all = await client.read(() => client.pb.collection(collection).getList(1, 1));
                allowed = all.totalItems === 0;
              }
            }
            else if (action === "view") {
              if (!recordId) throw new Error("view testing requires recordId.");
              result = await testClient.collection(collection).getOne(recordId);
            } else if (action === "create") result = await testClient.collection(collection).create(data ?? {});
            else if (action === "update") {
              if (!recordId) throw new Error("update testing requires recordId.");
              result = await testClient.collection(collection).update(recordId, data ?? {});
            } else {
              if (!recordId) throw new Error("delete testing requires recordId.");
              result = await testClient.collection(collection).delete(recordId);
            }
          } catch (error) {
            allowed = false;
            const response = error as { status?: number };
            status = typeof response.status === "number" ? response.status : 0;
            result = errorMessage(error);
          }

          if (allowMutations) {
            await appendAudit(config.stateDir, {
              instance: name,
              tool: "pb_rules_test",
              arguments: { collection, action, recordId, asUser, data, allowMutations },
              outcome: allowed ? "success" : "failure",
            });
          }
          return toolResult(`Rules test: ${action}`, {
            collection,
            action,
            asUser: asUser ?? "guest",
            allowed,
            status,
            result,
          });
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );
  }

  if (config.toolsets.includes("files")) {
    server.registerTool(
      "pb_file_upload",
      {
        description: "Upload a local file inside PB_MCP_DATA_DIR into a record file field. Appends to multi-file fields; replaces a single-file field.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          field: z.string().min(1).max(255),
          sourcePath: z.string().min(1).max(4096),
          filename: z.string().min(1).max(255).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: writeAnnotations,
      },
      async ({ instance, collection, id, field, sourcePath, filename }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const collectionData = await client.read(() =>
            client.pb.collections.getOne(collection));
          const fileField = collectionData.fields.find((item) =>
            item.name === field && item.type === "file");
          if (!fileField) throw new Error(`File field "${field}" was not found.`);
          const source = await readAllowedFile(config, sourcePath);
          const basename = filename ??
            source.resolved.split(/[\\/]/).at(-1) ?? "upload";
          if (basename.includes("/") || basename.includes("\\") || basename.includes("\0")) {
            throw new Error("filename must be a single safe filename.");
          }
          const form = new FormData();
          const bytes = source.file.buffer.slice(
            source.file.byteOffset,
            source.file.byteOffset + source.file.byteLength,
          ) as ArrayBuffer;
          const key = Number((fileField as { maxSelect?: number }).maxSelect) > 1 ? `${field}+` : field;
          form.append(key, new Blob([bytes]), basename);
          return auditedWrite(config, client, name, "pb_file_upload", {
            collection,
            id,
            field,
            sourcePath: source.resolved,
            filename: basename,
          }, () => client.pb.collection(collection).update(id, form));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_file_url",
      {
        description: "Build a public or private file URL. Private files require a temporary superuser file token.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          filename: z.string().min(1).max(255),
          protected: z.boolean().default(false),
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, id, filename, protected: protectedFile }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const record = await client.read(() =>
            client.pb.collection(collection).getOne(id));
          const token = protectedFile
            ? await client.read(() => client.pb.files.getToken())
            : undefined;
          const url = client.pb.files.getURL(
            record,
            filename,
            token ? { token } : undefined,
          );
          return toolResult(`File URL (instance "${name}")`, {
            url,
            protected: protectedFile,
          });
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_file_download",
      {
        description: "Download a record file into PB_MCP_DATA_DIR; private files use an internally generated file token.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          filename: z.string().min(1).max(255),
          destinationPath: z.string().min(1).max(4096),
          protected: z.boolean().default(false),
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, id, filename, destinationPath, protected: protectedFile }) => {
        try {
          const { name, client } = instanceClient(clients, instance, "read");
          const record = await client.read(() =>
            client.pb.collection(collection).getOne(id));
          const token = protectedFile
            ? await client.read(() => client.pb.files.getToken())
            : undefined;
          const url = client.pb.files.getURL(record, filename, token ? { token } : undefined);
          const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
          if (!response.ok) throw new Error(`PocketBase file download returned HTTP ${response.status}.`);
          const output = await writeAllowedFile(config, destinationPath, new Uint8Array(await response.arrayBuffer()));
          return toolResult(`File downloaded (instance "${name}")`, { path: output, filename });
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );

    server.registerTool(
      "pb_file_remove",
      {
        description: "Preview and remove one named file from a record file field. Requires write/admin mode and confirmation.",
        inputSchema: z.object({
          instance: instanceInput,
          collection: collectionInput,
          id: z.string().min(1).max(255),
          field: z.string().min(1).max(255),
          filename: z.string().min(1).max(255),
          dry_run: z.boolean().default(false),
          confirm_token: z.string().min(1).max(4096).optional(),
        }),
        outputSchema: toolOutputSchema,
        annotations: destructiveAnnotations,
      },
      async ({ instance, collection, id, field, filename, dry_run, confirm_token }) => {
        try {
          const { name, client } = instanceClient(clients, instance);
          const collectionData = await client.read(() =>
            client.pb.collections.getOne(collection));
          if (!collectionData.fields.some((item) => item.name === field && item.type === "file")) {
            throw new Error(`File field "${field}" was not found.`);
          }
          const record = await client.read(() => client.pb.collection(collection).getOne(id));
          if (![record[field]].flat().includes(filename)) {
            throw new Error(`File "${filename}" was not found in field "${field}".`);
          }
          const args = { collection, id, field, filename };
          const preview = { collection, id, field, filename };
          if (dry_run) {
            return toolResult("File remove dry run", { action: "remove", preview, wouldMutate: true });
          }
          if (!confirm_token) {
            return toolResult("File remove preview; call again with confirm_token.", {
              action: "preview",
              ...preview,
              confirm_token: createConfirmation(
                config.confirmationSecret,
                name,
                "pb_file_remove",
                args,
                preview,
              ),
            });
          }
          await consumeConfirmation(
            config.stateDir,
            config.confirmationSecret,
            confirm_token,
            name,
            "pb_file_remove",
            args,
            preview,
          );
          const data = { [`${field}-`]: filename };
          return auditedWrite(config, client, name, "pb_file_remove", args, () =>
            client.pb.collection(collection).update(id, data));
        } catch (error) {
          return toolError(errorMessage(error));
        }
      },
    );
  }
}
