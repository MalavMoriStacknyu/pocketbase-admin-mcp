# PocketBase MCP Server: Build Spec

For an AI coding agent · Written 29 December 2026

## 1. Mission and agent rules

Build `pocketbase-mcp`, a production-quality Model Context Protocol server that lets an AI assistant inspect, build and operate a PocketBase backend safely.

Rules for the implementing agent:

1. Work through the milestones in section 12 in order. Do not start one until the previous one passes its checks.
2. PocketBase and MCP both changed recently. Verify every endpoint and SDK call against current docs or source before using it. Do not rely on memory.
3. Test against a real PocketBase binary, not only mocks.
4. Never weaken a safety rule in section 6 to make a test pass.
5. Record decisions and any deviation from this spec in `DECISIONS.md`.

## 2. Version facts to check first

| Item | Target | Note |
| --- | --- | --- |
| PocketBase server | 0.43.3 or later | Development moved from GitHub to `ganigeorgiev.com/pocketbase/pocketbase` after 0.40.6, so GitHub releases are out of date |
| PocketBase JS SDK (`pocketbase`) | 0.29.0 (stable) | 0.30 is still a release candidate |
| MCP TypeScript SDK | `@modelcontextprotocol/server` 2.x | Implements the 2026-07-28 spec. Do not use the old `@modelcontextprotocol/sdk` v1 package |
| Node.js | 20 or later | Current LTS preferred |
| Schema library | Zod 4 |  |

Docs: `https://pocketbase.io/docs` and `https://ts.sdk.modelcontextprotocol.io/v2`.

Two behaviours that matter:

- Since PocketBase 0.42.0, a request with an unknown or expired `Authorization` token gets a 401 instead of being treated as a guest. Handle expiry explicitly, and never forward an MCP client’s token to PocketBase.
- Since 0.23, collections use a `fields` array (not `schema`), and admins are records in the `_superusers` collection. Most older examples online are wrong.

## 3. Scope

In scope: schema management, record CRUD and queries, auth users, files, access rules, settings, logs, backups, crons, SQL console, migrations and hooks scaffolding, type generation, multiple instances.

Out of scope for v1: a web UI, hosting or deploying PocketBase, and long-lived realtime subscriptions (see M6).

## 4. Architecture

TypeScript, ESM, strict mode. The server is a separate process that talks to PocketBase over its REST API. Support two transports: stdio (default) and Streamable HTTP (optional).

```
src/
  index.ts          CLI entry, transport selection
  server.ts         creates the MCP server, registers toolsets
  config.ts         env and config file, validated with Zod
  pb/client.ts      one client per instance, auth, retry, timeouts
  pb/errors.ts      maps PocketBase errors to tool errors
  safety/           modes, confirmation, redaction, audit log
  tools/            one file per toolset
  resources/
  prompts/
  util/             pagination, truncation, diff
test/
  unit/
  integration/      starts a throwaway PocketBase
```

Use the JS SDK where it has a wrapper and `pb.send()` for endpoints it lacks. Disable the SDK’s auto-cancellation (`pb.autoCancellation(false)`), or parallel tool calls will cancel each other.

## 5. Configuration and authentication

| Variable | Default | Meaning |
| --- | --- | --- |
| `PB_URL` | `http://127.0.0.1:8090` | Instance URL |
| `PB_TOKEN` | none | Superuser token (preferred) |
| `PB_EMAIL`, `PB_PASSWORD` | none | Superuser login, used if no token |
| `PB_MCP_MODE` | `readonly` | `readonly`, `write` or `admin` |
| `PB_MCP_TOOLSETS` | `core,schema,records` | Comma-separated list, or `all` |
| `PB_MCP_CONFIG` | none | JSON file with several named instances |
| `PB_MCP_DATA_DIR` | none | Local PocketBase project folder, needed for file scaffolding |
| `PB_MCP_HTTP_TOKEN` | none | Required when HTTP transport is on |

- Password login: `POST /api/collections/_superusers/auth-with-password`. With password login, re-authenticate before expiry and once after a 401. A static token cannot be renewed, so fail with setup help. If superuser MFA is on, password login returns 401 with an mfaId: do not retry, ask for a token.
- A long-lived token is a non-renewable superuser impersonate token, made in the Dashboard or with the impersonate endpoint. Changing that superuser’s password revokes it. Document both in the README.
- With several instances, every tool takes an optional `instance` argument. Each instance has its own mode, so production can stay `readonly`.

## 6. Safety requirements

The server holds superuser power, so these are mandatory.

1. **Modes.** `readonly` allows reads only. `write` adds record and file changes. `admin` adds schema, rules, settings, backups, crons and SQL. Tools above the current mode are not registered, and the handler checks the mode again.
2. **Confirmation.** Destructive actions (delete, truncate, restore, import with delete, field removal, SQL writes) are two-step. The first call returns a preview with affected counts and a short-lived `confirm_token` bound to the exact arguments, instance and previewed counts. Sign it (HMAC), expire it after 5 minutes and accept it once. The second call, with the token, executes. State in the README that this guards against mistakes, not against a hostile agent. Modes and client-side approval are the real boundary.
3. **Dry run.** Every bulk or schema tool accepts `dry_run`.
4. **Backups.** Before a destructive schema change or restore, offer an automatic backup (on by default).
5. **Redaction.** Never return passwords, `tokenKey`, token secrets, SMTP or S3 secrets or OAuth2 client secrets. Never log credentials.
6. **Untrusted data.** Record contents and logs can contain prompt injection. Return them as clearly delimited data and never act on them inside the server.
7. **SQL.** SQL tools are off unless the `sql` toolset is enabled and mode is `admin`. Do not treat a `SELECT` prefix check as protection. Require confirmation for every SQL call and show the full query, because one call can hold several statements and returns only the last result.
8. **Files.** Uploads may only read paths inside configured allowed folders. Resolve symlinks before checking.
9. **HTTP transport.** Bind to localhost by default, require a bearer token, validate `Origin` and `Host`.
10. **Audit.** Append one JSON line per mutating call: time, instance, tool, redacted arguments, outcome.

### Further safety requirements

These are as mandatory as the rules above.

- **System collections.** Record, batch, bulk and import tools must refuse writes to `_superusers` and other `_` collections unless mode is `admin`. Without this, `write` mode could create a superuser.
- **Impersonation.** `pb_user_impersonate` is off unless explicitly enabled, never targets `_superusers`, and is the one tool allowed to return a token. Say so in its description. `pb_rules_test` must use its token internally and never return it.
- **Batch deletes.** A batch containing a delete needs the same confirmation as a single delete.
- **Cascades.** Delete and truncate previews must include records and files removed by cascade relations.
- **Imports.** `deleteMissing` defaults to false. When true it deletes collections, fields and their data, so list every loss in the preview.
- **Backups.** A backup file holds the whole database. Save downloads only to allowed folders.

### Protocol and platform behaviour

- The 2026-07-28 MCP protocol is stateless. Nothing, including confirmation, may depend on a session. Read the SDK’s migration guide and test both old and new protocol clients on both transports.
- The batch API may be disabled, and it caps requests per batch. Read `batch.maxRequests` from settings and chunk to it.
- A prebuilt PocketBase normally writes migration files for schema changes made through the API. Dev tools must not create duplicates.
- A failed create rule returns 400; failed view, update or delete rules return 404; a failed list rule returns 200 with no items; a locked rule returns 403. `pb_rules_test` must interpret these correctly.

## 7. Tool design conventions

- Names are `pb_<noun>_<verb>`. Descriptions say what the tool does, when to use it, and give one example.
- Set tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
- Define input and output schemas with Zod. Return structured content plus a short text summary.
- Default `perPage` is 30, maximum 200 per tool call. Cap responses at about 50,000 characters and say what was cut and how to get the rest.
- Support `fields` on read tools so the agent can save context.
- Never build filter strings by concatenation. Use `pb.filter()` with placeholders for values.
- Error messages state the status, the per-field validation errors and a next step.
- Log to stderr only. Anything else on stdout breaks stdio.

## 8. Tool catalog

### core (always on)

| Tool | Purpose |
| --- | --- |
| `pb_health` | Health, URL, mode, enabled toolsets, detected version if available |
| `pb_instances_list` | Configured instances, without secrets |
| `pb_overview` | Collections with type, record counts and relations. The agent’s first call |

### schema

| Tool | Purpose |
| --- | --- |
| `pb_collections_list`, `pb_collection_get` | Full definitions: fields, indexes, rules |
| `pb_collection_scaffolds` | Default shapes for base, auth and view types |
| `pb_collection_create`, `pb_collection_update`, `pb_collection_delete`, `pb_collection_truncate` | Manage collections |
| `pb_field_add`, `pb_field_update`, `pb_field_remove` | Safe single-field edits |
| `pb_index_add`, `pb_index_remove` | Manage indexes |
| `pb_view_preview` | Check a view query before saving it |
| `pb_schema_export`, `pb_schema_diff`, `pb_schema_import` | Move schema between instances, diff first |

Requirements:

- Field edits must read the collection, modify the array and write it back, keeping every existing field `id`. A field left out of an update is dropped along with its data.
- Renaming means changing `name` while keeping `id`.
- Accept a relation target by collection name and resolve it to `collectionId`.
- `created` and `updated` are `autodate` fields. Add them by default to new base collections.

### records

| Tool | Purpose |
| --- | --- |
| `pb_records_list` | `filter`, `sort`, `expand`, `fields`, `page`, `perPage`, `skipTotal` |
| `pb_record_get`, `pb_record_first` | By id, or first match of a filter |
| `pb_records_count` | Count without fetching rows |
| `pb_record_create`, `pb_record_update`, `pb_record_delete` | Single writes |
| `pb_records_batch` | Atomic create, update, upsert and delete through `POST /api/batch` |
| `pb_records_bulk_update`, `pb_records_bulk_delete` | By filter, with preview and confirmation |
| `pb_records_import`, `pb_records_export` | JSON and CSV |
| `pb_records_seed` | Fake data that respects field types and relations |

The batch API is disabled by default in PocketBase. Detect this and explain how to enable it. Do not silently fall back to non-atomic writes. Report partial progress for any chunked bulk job.

### auth

| Tool | Purpose |
| --- | --- |
| `pb_auth_methods` | Enabled methods per auth collection |
| `pb_user_create`, `pb_user_update` | Manage auth records |
| `pb_user_request_verification`, `pb_user_request_password_reset`, `pb_user_request_email_change` | Trigger emails |
| `pb_user_impersonate` | Admin only, confirmation required, short default duration |
| `pb_external_auths_list`, `pb_external_auth_unlink` | Linked OAuth2 accounts |

### rules

| Tool | Purpose |
| --- | --- |
| `pb_rules_get`, `pb_rules_set` | List, view, create, update and delete rules, plus auth and manage rules |
| `pb_rules_audit` | Flag public write rules, exposed personal data, overly broad auth rules |
| `pb_rules_test` | Run an action as a chosen user and report allowed or denied |

`null` means superusers only. An empty string means anyone, including guests. Keep the two distinct in schemas and always explain the difference in previews. `pb_rules_test` performs real requests, so test writes only against a disposable instance.

### files

`pb_file_upload` (multipart), `pb_file_url` (with a file token for protected files), `pb_file_download` (into an allowed folder), `pb_file_remove`.

### admin

| Tool | Purpose |
| --- | --- |
| `pb_settings_get`, `pb_settings_update` | Redacted on read; never write redacted placeholders back |
| `pb_settings_test_email`, `pb_settings_test_s3` | Connectivity checks |
| `pb_logs_list`, `pb_log_get`, `pb_logs_stats`, `pb_logs_truncate` | Debugging |
| `pb_backups_list`, `pb_backup_create`, `pb_backup_download`, `pb_backup_upload`, `pb_backup_restore`, `pb_backup_delete` | Backups. Restore restarts the server, so wait on health afterwards |
| `pb_crons_list`, `pb_cron_run` | Scheduled jobs |

### sql

`pb_sql_query` uses the superuser endpoint `POST /api/sql`, added in 0.39. The request body has one field, query. Cap returned rows. Raw SQL bypasses redaction and can read or change anything, so treat this toolset as full database access.

### dev

| Tool | Purpose |
| --- | --- |
| `pb_types_generate` | TypeScript types from the live schema |
| `pb_migration_create` | A JS file in `pb_migrations`, with up and down |
| `pb_hook_scaffold` | A `pb_hooks/*.pb.js` file for a chosen event, route or cron |
| `pb_client_snippet` | JS or Dart code for a given query |
| `pb_docs_search` | Search a bundled, version-stamped index of docs links and short original notes |

Dev tools write only inside `PB_MCP_DATA_DIR` and never overwrite a file without confirmation.

## 9. Resources and prompts

Resources:

- `pocketbase://{instance}/schema`
- `pocketbase://{instance}/collections/{name}`
- `pocketbase://{instance}/rules`
- `pocketbase://guides/filter-syntax`

Prompts: `design_schema`, `security_review`, `debug_api_error`, `write_migration`, `optimize_query`.

Resources and prompts are extras. Everything essential must also work through tools, since client support varies.

## 10. Error handling and reliability

| Case | Behaviour |
| --- | --- |
| Server unreachable | Name the URL and suggest checking that PocketBase is running |
| 400 | Return the field-level errors |
| 401 | Password login: log in again once. Static token: fail with setup help. MFA response: do not retry |
| 403 | Explain which permission is missing |
| 404 | Suggest close collection names |
| 429 | Back off and retry reads |
| Timeout | 30 s default. Never auto-retry a write |

## 11. Testing

- Unit tests with Vitest: config, mode gating, confirmation tokens, redaction, truncation, schema diff.
- Integration tests: a script downloads a pinned PocketBase binary, from the ganigeorgiev.com releases (not GitHub), verifies it against the release checksums.txt, creates a temp data dir, runs `./pocketbase superuser upsert EMAIL PASS`, starts `serve` and waits for `/api/health`. Create the superuser before `serve` to avoid database lock errors on a fresh directory.
- MCP end-to-end tests with the official client over both transports.
- Security tests: readonly cannot mutate by any tool; reused, expired or altered confirm tokens fail; path traversal and symlinks are rejected; no secret appears in any output or log.
- Data safety test: add, rename and remove fields on a filled collection and check the other data survives.

## 12. Milestones

| # | Deliverable | Done when |
| --- | --- | --- |
| M0 | Scaffold, config, client, `pb_health`, CI, test harness | An MCP client connects and gets health |
| M1 | Read-only schema and record tools, `pb_overview` | Integration tests pass in `readonly` |
| M2 | Modes, confirmation, audit, record writes, batch | Security tests pass |
| M3 | Schema writes, field tools, diff and import | Data safety test passes |
| M4 | Auth, rules, files | Rules audit finds seeded mistakes |
| M5 | Admin, SQL, backups | Backup and restore round trip works (check Windows restore support first and skip there if unsupported) |
| M6 | Dev tools, resources, prompts, multi-instance, HTTP transport. Optional `pb_realtime_watch` that collects events for at most 60 s | Both transports pass end to end |
| M7 | README, client config examples, npm package, Dockerfile | A new user connects in under 5 minutes |

## 13. Definition of done

- [ ] Lint, type check and all tests pass in CI on Linux, macOS and Windows
- [ ] `npx @your-scope/pocketbase-mcp` starts with only `PB_URL` and `PB_TOKEN` set (replace @your-scope with your own: the unscoped npm name pocketbase-mcp is already taken)
- [ ] README lists every tool, its mode and toolset, generated from code
- [ ] README covers setup for Claude Desktop, Claude Code, Cursor and VS Code
- [ ] README has a security section that says not to point `admin` mode at production
- [ ] Supported PocketBase versions are stated, and CI tests them

Example stdio client config:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "npx",
      "args": ["-y", "@your-scope/pocketbase-mcp"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_TOKEN": "your-superuser-token",
        "PB_MCP_MODE": "readonly"
      }
    }
  }
}
```

Use this config only after the package is built and published. Before that, point `command` at the local build.

## 14. Endpoint reference and sources

Checked on 29 December 2026. Collections and settings paths come from the official 0.43.3 docs. Cron and restore paths come from older official docs, and the impersonate path from a community SDK. Integration tests must confirm all of them.

| Action | Request |
| --- | --- |
| Import collections | `PUT /api/collections/import` |
| Truncate collection | `DELETE /api/collections/{c}/truncate` |
| Collection scaffolds | `GET /api/collections/meta/scaffolds` |
| Preview view query | `POST /api/collections/meta/dry-run-view` |
| Settings | `GET`, `PATCH /api/settings` |
| Test S3, test email | `POST /api/settings/test/s3`, `POST /api/settings/test/email` |
| Run cron | `POST /api/crons/{jobId}` |
| Restore backup | `POST /api/backups/{key}/restore` |
| Impersonate | `POST /api/collections/{c}/impersonate/{id}` |
| Raw SQL | `POST /api/sql` |

The official import example still uses the old `schema` key. Send `fields`.

Sources: [authentication](https://pocketbase.io/docs/authentication), [collections API](https://pocketbase.io/docs/api-collections/), [settings API](https://pocketbase.io/docs/api-settings/), [SQL API](https://pocketbase.io/docs/api-sql/), [rules and filters](https://pocketbase.io/docs/api-rules-and-filters/), [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
