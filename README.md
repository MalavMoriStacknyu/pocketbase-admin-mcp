# PocketBase MCP

An MCP server for inspecting and operating PocketBase. This build completes M0 through M7: readonly health and schema inspection,
guarded record and schema writes, auth/rules/files, admin/SQL/backups, dev tools,
resources/prompts, local HTTP transport, and npm packaging.

## Contents

- [Requirements](#requirements)
- [Run locally](#run-locally)
- [Package installation](#package)
- [Configuration](#configuration)
- [MCP client configuration](#mcp-client-configuration)
- [Toolsets and access modes](#toolsets-and-access-modes)
- [Read-only tools](#read-only-tools-m0-m1)
- [Record operations](#record-write-tools-m2)
- [Schema operations](#schema-tools-m3)
- [Auth, rules, and files](#auth-rules-and-file-tools-m4)
- [Admin and SQL](#admin-tools-m5)
- [Developer tools, resources, prompts, and HTTP](#dev-tools-resources-prompts-and-http-m6)
- [Docker](#docker)
- [Security guidance](#security)
- [Tests](#tests)
- [License](#license)

## Requirements

- Node.js 24+
- PocketBase server 0.43.3+

## Run locally

```sh
npm ci
npm run build
npm start
```

## Package

The npm package name is `pocketbase-admin-mcp`.

```sh
npx -y pocketbase-admin-mcp
```

Run it in write/admin mode only with a persistent confirmation secret and state
directory:

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=admin \
PB_MCP_CONFIRMATION_SECRET='replace-with-at-least-32-random-characters' \
PB_MCP_STATE_DIR=/absolute/private/path \
npx -y pocketbase-admin-mcp
```

By default the server connects to `http://127.0.0.1:8090` without credentials.
Configure a superuser token (preferred) or password login:

```sh
PB_URL=http://127.0.0.1:8090 PB_TOKEN=your-superuser-token npm start
```

Use a superuser impersonate token created in the PocketBase Dashboard; it cannot
be renewed, so replace it if it expires or is revoked.

Alternatively set both `PB_EMAIL` and `PB_PASSWORD`. Password login uses the
`_superusers` collection, reauthenticates before token expiry, and handles one
reauthentication after a 401. MFA password logins require a superuser token.

## Configuration

The default instance is configured through `PB_URL` and either `PB_TOKEN` or
the pair `PB_EMAIL` and `PB_PASSWORD`. Do not set both authentication methods.
`PB_URL` defaults to the local PocketBase URL shown above. A named instance can
override the default mode and can use a token or email/password pair.

### Multiple instances

Set `PB_MCP_CONFIG` to a JSON file containing additional named instances:

```json
{
  "instances": {
    "staging": {
      "url": "https://staging.example.com",
      "token": "staging-superuser-token",
      "mode": "readonly"
    }
  }
}
```

The `default` instance always comes from environment variables. Each named
instance may set `url`, `token` or `email`/`password`, `mode`, and per-instance
tool policies. Instance names may contain letters, numbers, `_`, and `-`.
Keep this file private and out of version control if it contains credentials.
Paths in `PB_MCP_CONFIG` and `PB_MCP_DATA_DIR` are resolved from the server's
working directory.

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PB_URL` | `http://127.0.0.1:8090` | URL for the default PocketBase instance. Remote URLs must use HTTPS. |
| `PB_TOKEN` | unset | PocketBase superuser impersonate token. Use this or `PB_EMAIL`/`PB_PASSWORD`. |
| `PB_EMAIL` | unset | Superuser email for password login; must be paired with `PB_PASSWORD`. |
| `PB_PASSWORD` | unset | Superuser password for password login; must be paired with `PB_EMAIL`. |
| `PB_MCP_MODE` | `readonly` | Default instance access mode: `readonly`, `write`, or `admin`. |
| `PB_MCP_CONFIG` | unset | Path to JSON file with additional named instances. |
| `PB_MCP_TOOLSETS` | `core,schema,records` | Comma-separated toolsets to enable; `all` enables every toolset. Core tools are always available. |
| `PB_MCP_ALLOW_TOOLS` | unset | Global tool allowlist; comma-separated names or `*`/`?` patterns. |
| `PB_MCP_DENY_TOOLS` | unset | Global tool denylist; deny rules take precedence over allow rules. |
| `PB_MCP_ALLOW_REMOTE_WRITES` | `false` | Must be `true` to enable `write` or `admin` mode for a non-loopback PocketBase URL. |
| `PB_MCP_DISPOSABLE` | `false` | Marks the default instance disposable for fake-record seeding and mutating rule tests. |
| `PB_MCP_DATA_DIR` | unset | Dedicated local subdirectory (separate from your PocketBase project root) for import/export files, file tools, backups, migrations, and hooks. Required by tools that access local files. |
| `PB_MCP_STATE_DIR` | `~/.local/state/pocketbase-mcp` | Persistent directory for confirmation state and the mutation audit log. Keep it private and stable. |
| `PB_MCP_CONFIRMATION_SECRET` | unset | Stable secret of at least 32 characters for signed destructive-operation confirmations. |
| `PB_MCP_TRANSPORT` | `stdio` | Server transport: `stdio` or `http`. |
| `PB_MCP_HTTP_HOST` | `127.0.0.1` | HTTP bind host; only `localhost`, `127.0.0.1`, or `::1` are accepted. |
| `PB_MCP_HTTP_PORT` | `8080` | HTTP port, from 1 through 65535. |
| `PB_MCP_HTTP_TOKEN` | unset | Required bearer token (at least 32 characters) when using HTTP transport. |

### Toolsets and access modes

A tool must be in an enabled toolset and allowed by the global and per-instance
tool policies. The `core` toolset is always enabled. Tool availability also
depends on the selected instance's access mode.

| Toolset | Provides |
| --- | --- |
| `core` | Health checks, instance listing, and backend overview. Always enabled. |
| `schema` | Collection inspection, schema changes, indexes, views, and schema import/export. |
| `records` | Record queries, CRUD, batch/bulk operations, import/export, and seeding. |
| `auth` | Auth methods, user lifecycle, OTP, OAuth2 provider listing, and external auth. |
| `rules` | Collection rule inspection, updates, auditing, and tests. |
| `files` | Record file upload, URL generation, download, and removal. |
| `admin` | Settings, logs, cron jobs, and backups. |
| `sql` | Raw SQL query tool; enabled separately from `admin`. |
| `dev` | Type generation, migration and hook scaffolding/discovery, SDK snippets, realtime watch, and documentation search. |

| Mode | PocketBase access |
| --- | --- |
| `readonly` | Read-only PocketBase operations. Some tools can still write local output files under `PB_MCP_DATA_DIR`. |
| `write` | Permits only operations explicitly supported in write mode. Admin-only operations and protected system collections remain blocked. |
| `admin` | Permits admin-only operations, including schema changes and supported superuser/system-collection operations. |

### Access-level commands

Run one of these commands in a terminal, replacing the URL and credential
placeholders. `PB_MCP_TOOLSETS=all` enables every toolset; the selected mode
still limits which PocketBase operations those tools may perform.

Full admin access with all toolsets:

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=admin \
PB_MCP_TOOLSETS=all \
PB_MCP_CONFIRMATION_SECRET='replace-with-at-least-32-random-characters' \
PB_MCP_STATE_DIR=/absolute/private/path \
npx -y pocketbase-admin-mcp
```

Write access with all toolsets (admin-only operations remain unavailable):

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=write \
PB_MCP_TOOLSETS=all \
PB_MCP_CONFIRMATION_SECRET='replace-with-at-least-32-random-characters' \
PB_MCP_STATE_DIR=/absolute/private/path \
npx -y pocketbase-admin-mcp
```

Read-only access with all toolsets:

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=readonly \
PB_MCP_TOOLSETS=all \
npx -y pocketbase-admin-mcp
```

Keep the confirmation secret stable and the state directory private and
persistent. Remote instances default to read-only; write and admin modes for
remote URLs also require `PB_MCP_ALLOW_REMOTE_WRITES=true`.

Toolsets do not grant permissions by themselves: for example, enabling `schema`
does not permit schema changes unless the selected instance is in `admin` mode.
Remote instances default to `readonly`; setting
`PB_MCP_ALLOW_REMOTE_WRITES=true` is an explicit opt-in to remote writes.

Credentials are not returned by tools or logged. Grant only the access
required, and avoid using `admin` mode against production unless its broad
permissions are specifically needed.

### Individual tool policies

Use `PB_MCP_ALLOW_TOOLS` and `PB_MCP_DENY_TOOLS` to restrict registration and
calls. Both accept comma-separated exact tool names or `*`/`?` patterns.
Deny rules take precedence over allow rules.

```sh
PB_MCP_ALLOW_TOOLS='pb_health,pb_overview,pb_records_*' \
PB_MCP_DENY_TOOLS='pb_record_delete,pb_records_batch' \
npm start
```

Named instances can also set `allowTools` and `denyTools`:

```json
{
  "instances": {
    "production": {
      "url": "https://pb.example.com",
      "mode": "readonly",
      "allowTools": ["pb_health", "pb_overview", "pb_records_*"],
      "denyTools": ["*_delete", "*_batch"],
      "disposable": false
    }
  }
}
```

## MCP client configuration

Claude Desktop, Claude Code, Cursor, and VS Code can start the local package
with the same stdio shape:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "npx",
      "args": ["-y", "pocketbase-admin-mcp"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_TOKEN": "your-superuser-token",
        "PB_MCP_MODE": "readonly"
      }
    }
  }
}
```

For Claude Desktop, place this in its MCP configuration. For Claude Code, add
the server through `claude mcp add` or the equivalent MCP settings. For Cursor
and VS Code, place the same JSON in the workspace or user MCP configuration.

When developing this checkout, replace the `npx` command with:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "node",
      "args": ["/absolute/path/to/pocketbase-mcp/dist/index.js"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_TOKEN": "your-superuser-token",
        "PB_MCP_MODE": "readonly"
      }
    }
  }
}
```

## Read-only tools (M0-M1)

- Core: `pb_health`, `pb_instances_list`, `pb_overview`
- Schema: `pb_collections_list`, `pb_collection_get`, `pb_collection_scaffolds`
- Records: `pb_records_list`, `pb_record_get`, `pb_record_first`, `pb_records_count`

Record filters support PocketBase `{:placeholder}` parameters through
`filterParams`; `filter` and `sort` reject references to hidden or secret-named
fields across record queries, exports, and bulk operations. Record and schema
outputs redact secret-like fields, are marked as untrusted data, and are bounded
to about 50,000 characters.

## Record write tools (M2)

Set `PB_MCP_MODE=write` to enable `pb_record_create`, `pb_record_update`,
`pb_record_delete`, `pb_records_bulk_update`, `pb_records_bulk_delete`, and
`pb_records_batch` for configured instances in write or admin mode.
`pb_records_import` creates records only and requires preview confirmation.
`pb_records_export` is read-only, writes redacted JSON or CSV into
`PB_MCP_DATA_DIR` (neutralizing spreadsheet formula prefixes on strings), and
cannot target `pb_hooks`, `pb_migrations`, or `pb_data`. The handlers enforce
each selected instance's mode; writes to `_` system collections require admin
mode, and writes to `_superusers` via `pb_record_create`, `pb_record_update`,
or `pb_records_batch` also require confirmation. Readonly instances do not
permit writes.

Delete tools first return an impact preview and a five-minute, HMAC-signed
`confirm_token` bound to the instance, arguments, and preview counts. The token
is single-use across process restarts. Configure
`PB_MCP_CONFIRMATION_SECRET` with a stable secret (32+ characters), and keep
`PB_MCP_STATE_DIR` persistent so used tokens remain consumed. Cascade previews
include cascaded record counts and file references; previews above 10,000
records are refused rather than reported incompletely.

Bulk record tools use placeholder filter expressions and the transactional batch
API. Both `pb_records_bulk_update` and `pb_records_bulk_delete` preview the
matched record IDs and require confirmation. Bulk delete previews also include
cascade impact and file references. The batch must be enabled and within
`batch.maxRequests`; there is no non-atomic fallback.

Record JSON/CSV import and export files are limited to 10 MB. Export files use
exclusive creation and do not overwrite existing paths.

Every attempted PocketBase mutation and policy denial is appended to
`audit.jsonl` under the state directory (`success`, `failure`, or `denied`),
with secret-like argument fields redacted. Keep the state directory private.
These confirmations help prevent mistakes, not a hostile agent; MCP client
approval and instance modes remain the actual security boundary.

`pb_records_batch` uses PocketBase's transactional batch API only. It checks
live `batch.enabled` and `batch.maxRequests` settings and never falls back to
separate writes. A batch that exceeds PocketBase's configured limit is rejected
to preserve atomicity; delete batches contain only deletes so their cascade
preview remains accurate. Enable batch support in PocketBase settings before
using this tool.

`pb_records_seed` creates fake records only in explicitly disposable instances
and base collections. It supports primitive fields and relations, is limited
to 1,000 records, and requires a dry-run or confirmation preview.

### Import and export file formats

`pb_records_import` is create-only. JSON input must be an array of record
objects:

```json
[
  { "title": "First post", "published": true },
  { "title": "Second post", "published": false }
]
```

CSV input uses the first row as field names:

```csv
title,published
First post,true
Second post,false
```

The format can be supplied explicitly or inferred from the file extension.
Import and export files are limited to 10 MB and must resolve inside
`PB_MCP_DATA_DIR`. Imports use PocketBase's transactional batch API, so batch
support must be enabled and the file must fit `batch.maxRequests`. Exports are
limited to 10,000 matching records, redact secret-like fields, and do not
overwrite an existing output file.

### Confirmation flow

For a confirmation-gated operation, first call the tool to receive a preview
and `confirm_token`. Review the preview, then call that same tool again with
the token and the same operation arguments within five minutes. Tokens are
bound to the instance, operation arguments, and preview, and can be consumed
only once. The confirmation secret is required to issue and validate signed
tokens; keep `PB_MCP_STATE_DIR` stable across restarts so consumed tokens remain
consumed. A token is not human approval: an MCP client or user must separately
review and authorize sensitive actions.

Confirmation-gated tools:
- **Records:** `pb_record_delete`, `pb_records_bulk_update`, `pb_records_bulk_delete`, `pb_records_import`, `pb_records_seed`, delete batches in `pb_records_batch`, and `_superusers` writes in `pb_record_create`, `pb_record_update`, and `pb_records_batch`.
- **Schema:** `pb_collection_delete`, `pb_collection_truncate`, `pb_field_remove`, `pb_field_update` (type changes), `pb_index_remove`, `pb_schema_import` (with `deleteMissing` or newly public/unauthenticated rules), and `pb_collection_create` / `pb_collection_update` when opening public/unauthenticated rules.
- **Auth, rules & files:** `pb_user_confirm_verification`, `pb_user_confirm_password_reset`, `pb_user_request_email_change`, `pb_user_confirm_email_change`, `pb_user_auth_otp`, `pb_user_impersonate`, `pb_external_auth_unlink`, `_superusers` writes in `pb_user_create` / `pb_user_update`, `pb_rules_set` (public/unauthenticated rule changes), and `pb_file_remove`.
- **Admin & SQL:** `pb_settings_update` (sensitive settings including `meta`, `rateLimits`, `trustedProxy`, `logs`, `smtp`, `s3`, `oauth2`, `mfa`, `otp`, `auth`, `password`, `secret`, `token`, `email`, `backup`, `cors`, `batch`, and `security`), `pb_settings_generate_apple_secret`, `pb_logs_truncate`, `pb_sql_query`, `pb_backup_upload` (overwrite), `pb_backup_restore`, and `pb_backup_delete`.
- **Dev & custom routes:** `pb_migration_create`, `pb_hook_scaffold` (both initial creation and overwrites), and `pb_custom_send` (mutating HTTP methods `POST`, `PUT`, `PATCH`, `DELETE`).

## Schema tools (M3)

Schema mutation tools require `PB_MCP_MODE=admin` and the `schema` toolset:

- Collection: `pb_collection_create`, `pb_collection_update`,
  `pb_collection_delete`, `pb_collection_truncate`
- Fields: `pb_field_add`, `pb_field_update`, `pb_field_remove`
- Indexes: `pb_index_add`, `pb_index_remove`
- Views and schema: `pb_view_preview`, `pb_schema_export`,
  `pb_schema_diff`, `pb_schema_import`

All schema mutations accept `dry_run`. Creating, updating, or importing a
collection that opens a rule to public or unauthenticated access (`""`,
tautologies such as `id != ''` / `1 = 1` / `true`, or rules without
`@request.auth`) needs a `confirm_token`. Collection and field updates preserve
existing field IDs; replacing a collection's `fields` array drops fields omitted
from the replacement. Field removal, field type changes, collection deletion,
truncation, index removal, and schema import with `deleteMissing` require
confirmation and preview loss counts. Automatic backups default to enabled for
destructive schema operations and can be explicitly disabled with
`create_backup:false`.

## Auth, rules, and file tools (M4)

Enable the `auth`, `rules`, and `files` toolsets to expose:

- Auth: `pb_auth_methods`, `pb_oauth2_providers_list`, `pb_user_create`,
  `pb_user_update`, `pb_user_request_verification`,
  `pb_user_confirm_verification`, `pb_user_request_password_reset`,
  `pb_user_confirm_password_reset`, `pb_user_request_email_change`,
  `pb_user_confirm_email_change`, `pb_user_request_otp`, `pb_user_auth_otp`,
  `pb_auth_refresh`, `pb_external_auths_list`, `pb_external_auth_unlink`, and
  `pb_user_impersonate`
- Rules: `pb_rules_get`, `pb_rules_set`, `pb_rules_audit`, `pb_rules_test`
- Files: `pb_file_upload`, `pb_file_url`, `pb_file_download`, `pb_file_remove`

Auth user writes allow write/admin mode except `_superusers`, which require
admin mode and confirmation. Verification confirmation, password-reset
confirmation, email-change request/confirmation, OTP authentication,
impersonation, external-auth unlink, and public/unauthenticated rule changes in
`pb_rules_set` require confirmation. `pb_rules_audit` also flags tautological
and unauthenticated rules (`id != ''`, `1 = 1`, or rules lacking
`@request.auth`).
`pb_rules_test` acts as a guest unless `asUser: {collection, id}` is given;
`recordId` is the record being viewed, updated, or deleted.
`pb_user_impersonate` is the only M4 tool that returns an auth token; it is
short-lived and must not be logged or forwarded. OTP authentication and refresh
do not return auth tokens.

File paths are restricted to resolved paths inside `PB_MCP_DATA_DIR` and must
not target PocketBase reserved directories (`pb_hooks`, `pb_migrations`,
`pb_data`). Symlinks and traversal outside that directory are rejected.
Downloads use exclusive creation and do not overwrite existing files.
`pb_file_url` builds unauthenticated public file URLs only; download protected
files server-side with `pb_file_download` instead. File removal requires
confirmation.

## Admin tools (M5)

Enable the `admin` toolset for settings, logs, crons, and backups. Enable the
`sql` toolset separately for `pb_sql_query`.

- Settings: `pb_settings_get`, `pb_settings_update`,
  `pb_settings_test_email`, `pb_settings_test_s3`,
  `pb_settings_generate_apple_secret`
- Logs: `pb_logs_list`, `pb_log_get`, `pb_logs_stats`, `pb_logs_truncate`
- Crons: `pb_crons_list`, `pb_cron_run`
- SQL: `pb_sql_query`
- Backups: `pb_backups_list`, `pb_backup_create`, `pb_backup_download`,
  `pb_backup_upload`, `pb_backup_restore`, `pb_backup_delete`

Secret-like settings are redacted and redacted placeholders are rejected on
updates. Sensitive settings updates (`meta`, `rateLimits`, `trustedProxy`,
`logs`, `smtp`, `s3`, `oauth2`, `mfa`, `otp`, `auth`, `password`, `secret`,
`token`, `email`, `backup`, `cors`, `batch`, `security`), log truncation, SQL
execution, backup restore/delete, and backup overwrite upload are
confirmation-gated. SQL previews include the complete query and do not
treat a `SELECT` prefix as authorization. Backup files are restricted to
`PB_MCP_DATA_DIR` outside reserved PocketBase directories; restore waits
briefly for PocketBase health to recover.

## Dev tools, resources, prompts, and HTTP (M6)

Enable the `dev` toolset for `pb_types_generate`, `pb_go_migration_generate`,
`pb_migration_create`, `pb_migrations_list`, `pb_hook_scaffold`, `pb_hooks_list`,
`pb_custom_send`, `pb_client_snippet`, `pb_realtime_watch`, and `pb_docs_search`.

- `pb_types_generate` supports both `language: "typescript"` (`pocketbase-typegen`-style `Collections`, `*Record`, `*Response<Texpand>`, `TypedPocketBase`, `select` literal unions, `GeoPoint`) and `language: "go"` (PocketBase `v0.43+` `core.BaseRecordProxy` wrappers, collection/field/`select` constants, and optional DTO structs).
- `pb_go_migration_generate` converts live collection schemas into PocketBase `v0.43+` Go migrations (`m.Register`), preserving collection/field IDs, rules, and indexes.
- `pb_custom_send` calls custom `pb_hooks` or Go `se.Router` routes with `authAs: "guest" | "user" | "superuser"` while blocking built-in `/api/*` and `/_` endpoints; mutating HTTP methods require confirmation.
- `pb_client_snippet` supports `target: "js" | "go"`, and `pb_docs_search` indexes both REST/JS APIs and PocketBase Go framework documentation.
- `pb_realtime_watch` subscribes to a collection or record for at most 60 seconds, caps returned events, and unsubscribes automatically (system collections cannot be watched).

Dev file writes stay inside `PB_MCP_DATA_DIR`; `pb_migration_create` and
`pb_hook_scaffold` require confirmation for initial creation (and hook
overwrites), migrations are never overwritten, `pb_types_generate` and
`pb_go_migration_generate` block reserved directories (`pb_hooks`,
`pb_migrations`, `pb_data`), and only previously generated files with our
header are replaced.

MCP resources expose live instance schema, collection, rules, and filter syntax
data, and follow the same toolsets (`schema`, `rules`) and tool policies as the
matching tools. Prompts provide schema, security, debugging, JS/Go migration,
Go hook/route, and query workflows.

### Using with Go-extended PocketBase

When building a custom PocketBase server in Go (`v0.43+`):

1. Enable `PB_MCP_TOOLSETS=all` (or include `dev`, `admin`, `sql`) against your local dev instance.
2. Generate typed Go wrappers and field constants with `pb_types_generate` (`language: "go"`, `goStyle: "proxy" | "struct" | "both"`).
3. Export live Admin UI/MCP schema changes into Go migrations via `pb_go_migration_generate`.
4. Smoke-test custom Go `se.Router` endpoints as `guest`, impersonated `user`, or `superuser` using `pb_custom_send`, inspect Go cron jobs via `pb_crons_list` / `pb_cron_run`, and debug handler logs via `pb_logs_list`.

Streamable HTTP is optional:

```sh
PB_MCP_TRANSPORT=http \
PB_MCP_HTTP_HOST=127.0.0.1 \
PB_MCP_HTTP_PORT=8080 \
PB_MCP_HTTP_TOKEN='replace-with-at-least-32-random-characters' \
npm start
```

The HTTP endpoint is `http://127.0.0.1:8080/mcp`. Host and Origin headers are
restricted to localhost names, and every request requires
`Authorization: Bearer <PB_MCP_HTTP_TOKEN>`. Stdio remains the default.

Remote PocketBase URLs must use HTTPS. Plain HTTP is accepted only for loopback
hosts such as `127.0.0.1` and `localhost`. HTTP MCP bindings must also remain
on loopback; network-interface binding is rejected.

## Docker

Build the image and run it over stdio. Host networking (Linux) lets the
container reach a PocketBase on `127.0.0.1`; otherwise use an HTTPS `PB_URL`.
The HTTP transport binds to loopback inside the container, so publishing a port
with `-p` does not work.

```sh
docker build -t pocketbase-mcp .
docker run -i --rm --network host \
  -e PB_URL=http://127.0.0.1:8090 \
  -e PB_TOKEN=your-superuser-token \
  pocketbase-mcp
```

Mount private state and a dedicated MCP data subdirectory (separate from your
PocketBase project root) explicitly when using file or write tools:

```sh
docker run --rm \
  -v /absolute/private-state:/state \
  -v /absolute/pocketbase-mcp-data:/mcp-data \
  -e PB_MCP_STATE_DIR=/state \
  -e PB_MCP_DATA_DIR=/mcp-data \
  -e PB_MCP_CONFIRMATION_SECRET=replace-with-at-least-32-random-characters \
  ...
```

## Security

- Do not point `admin` mode or the SQL toolset at production.
- Point `PB_MCP_DATA_DIR` at a dedicated subdirectory separate from the PocketBase
  project root (`pb_data`, `pb_hooks`, `pb_migrations`); file, export, backup,
  and type-generation tools also enforce reserved-directory blocks.
- Use a static superuser impersonate token or password login only as required.
- Keep `PB_MCP_CONFIRMATION_SECRET` and `PB_MCP_STATE_DIR` private and stable.
- Confirmation tokens protect against mistakes, not a hostile MCP agent.
  They are not human approval: the model receives the token and can use it right away.
- MCP client approval and instance modes are the real authorization boundary.
- Credentials are never printed by normal tools or written to the audit log.
- HTTP binds locally by default and requires a bearer token plus Host/Origin
  validation.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).

## Tests

```sh
npm run test:unit
npm run test:integration
npm test
```

The integration test downloads PocketBase v0.43.3 from the official release
site, verifies its published SHA-256 checksum, starts a temporary local server,
and connects to the MCP process with the official MCP client.
