# Implementation decisions

- Follow the supplied milestone order. M0-M7 are complete.
- Use `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/client` 2.6.0, using the official v2 `serveStdio` entry point and Zod 4 object schemas.
- Use PocketBase JS SDK 0.30.0 and support PocketBase server 0.43.3+. The integration test downloads the server release from `ganigeorgiev.com`, verifies the official `checksums.txt` SHA-256 entry, then provisions a disposable superuser before starting `serve`.
- Keep `default` configured from environment variables and add named instances from `PB_MCP_CONFIG`; instance secrets are never included in health output.
- `pb_health` reports `version: null` when the health endpoint does not expose a version. The verified `/api/health` response has health status, message and data, but no guaranteed version field.
- Read-only schema and record inspection is registered only for enabled toolsets. Record write tools require non-readonly mode; destructive operations additionally require confirmation controls.
- Record write tools are registered only when the records toolset is enabled and at least one configured instance is writable. Each handler rechecks the selected instance's mode; writes to `_` collections require admin mode.
- `pb_records_seed` is restricted to explicitly disposable instances and base collections, supports primitive/select/relation fields, caps count at 1,000, and requires preview confirmation.
- Delete confirmations are HMAC-signed, expire after five minutes, bind the exact instance, arguments, and cascade preview, and use an exclusive on-disk nonce claim for one-time consumption across process restarts. The secret comes from `PB_MCP_CONFIRMATION_SECRET`; persistent state and JSONL audit entries use `PB_MCP_STATE_DIR`.
- Delete previews enumerate PocketBase relation fields with `cascadeDelete`, count attached file references, and recompute impact immediately before execution. They fail closed above 10,000 affected records. The cascade direction and API behavior are exercised against PocketBase v0.43.3.
- The batch tool reads live batch settings and refuses when disabled or over `batch.maxRequests`. It does not split a requested atomic batch into multiple transactions; delete batches are delete-only to keep their previews accurate.
- PocketBase v0.43.3 returns relation metadata such as `collectionId` directly on each field, so `pb_overview` reads that property rather than a legacy nested `options` object.
- M3 schema tools require admin mode and recheck the selected instance mode. Collection creation normalizes text fields and explicitly adds `created`/`updated` autodate fields for base collections.
- Collection and field updates preserve existing field IDs. Replacing a collection fields array is treated as a field-removal operation and requires confirmation. Field type changes require confirmation; renames retain the existing ID and data.
- Destructive M3 operations use the same durable HMAC confirmation mechanism as M2 and default to an automatic PocketBase backup. Field removal, collection truncation/deletion, index removal, and `deleteMissing` schema imports expose preview counts before execution.
- M4 auth tools require the auth toolset and respect instance write/admin modes. `_superusers` management and impersonation remain admin-only; impersonation is confirmation-gated and returns a short-lived token from the one tool explicitly allowed to do so.
- M4 auth lifecycle tools cover verification/reset/email-change confirmations, OTP request/authentication, and auth refresh. Verification, reset, email-change, and OTP authentication are confirmation-gated. OTP and auth results never return OTP passwords or auth tokens.
- OAuth2 provider discovery is read-only (`pb_oauth2_providers_list`). Admin Apple OAuth2 client-secret JWT generation is exposed via `pb_settings_generate_apple_secret` in `admin` mode with confirmation, returning the generated secret once with an explicit non-redaction notice.
- M4 rules tools use live collection definitions. `null` and `""` remain distinct: null is superusers-only and an empty string is public. Rules test uses real requests and reports allow/deny status explicitly.
- M4 file tools use `PB_MCP_DATA_DIR` as their allowed root, resolving source/destination symlinks and rejecting traversal. File removal is confirmation-gated; protected URLs obtain a temporary PocketBase file token internally.
- M5 admin tools require admin mode. The raw SQL tool is registered only when the separate `sql` toolset is enabled and every SQL call requires confirmation of the full query.
- M5 backup names follow PocketBase v0.43.3's server validation: lowercase alphanumeric characters, `_`, or `-`, ending in `.zip`, at most 150 characters. Backup downloads/uploads stay inside `PB_MCP_DATA_DIR`; restore is confirmed and waits for server health.
- M5 restore integration is skipped on Windows as allowed by the build spec; backup create/list/download/delete is cross-platform.
- M6 dev tools write only inside `PB_MCP_DATA_DIR`, resolve symlinks, never overwrite migrations, and refuse existing hooks without confirmation. Types, snippets, docs search, resources, and prompts use live or bundled version-stamped information.
- M6 migration discovery lists only regular files under `PB_MCP_DATA_DIR/pb_migrations`, skips missing directories, and rejects files that resolve outside the allowed root.
- M6 hook discovery uses the same regular-file and symlink-safe inventory rules under `PB_MCP_DATA_DIR/pb_hooks`.
- M6 realtime watches are bounded to 60 seconds and 200 events, default to 5 seconds and 50 events, resolve collection names/IDs up front so `_` / system collections cannot be watched even by ID, and unsubscribe automatically on completion or error.
- M6 type and Go dev support: `pb_types_generate` supports both TypeScript (`pocketbase-typegen`-style output) and Go (`core.BaseRecordProxy` wrappers, constants, and optional DTO structs); `pb_go_migration_generate` generates PocketBase v0.43+ `m.Register` Go migrations; `pb_client_snippet` supports `js` and `go`; `pb_docs_search` indexes REST/JS and Go framework docs; and prompts include Go support in `write_migration` plus `write_go_hook`.
- M6 `pb_custom_send` calls custom PocketBase routes (`guest`, impersonated `user`, or `superuser` auth) while blocking built-in `/api/*` and `/_` routes, forbidden headers, cross-origin targets, and path traversal, and requires confirmation for mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`).
- M6 HTTP uses the official MCP 2026-era createMcpHandler and Node adapter, binds localhost only, requires a bearer token, and validates Host/Origin headers. Stdio remains the default transport.
- M7 publishes the server under the unscoped npm name `pocketbase-admin-mcp`; `pocketbase-mcp` is already published. GitHub Actions uses npm trusted publishing (OIDC) to stage releases; a maintainer approves each staged package with 2FA. `prepack` rebuilds `dist`; Docker builds in a separate stage and runs production dependencies as the `node` user.
- Remote PocketBase URLs require HTTPS; plain HTTP is allowed only for loopback hosts. HTTP MCP bindings are limited to loopback hosts.
- External-auth unlink operations require admin mode. M6 resources redact secret-like collection/settings fields, and SQL audit entries replace free-form SQL text with a redacted marker plus length.

## Verified sources

- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) and its [v1-to-v2 migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2.html)
- PocketBase [health API](https://pocketbase.io/docs/api-health/) and [authentication docs](https://pocketbase.io/docs/authentication/)
- PocketBase [v0.43.3 release record](https://ganigeorgiev.com/pocketbase/releases?expr=tag%3D%22v0.43.3%22); the integration test downloads its archive and checksum from the official release asset API
