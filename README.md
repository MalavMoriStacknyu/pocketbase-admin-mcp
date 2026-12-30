# PocketBase MCP

An MCP server for inspecting and operating PocketBase. This build completes M0 through M7: readonly health and schema inspection,
guarded record and schema writes, auth/rules/files, admin/SQL/backups, dev tools,
resources/prompts, local HTTP transport, and npm packaging.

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

The npm package name is `@malavmoristacknyu/pocketbase-mcp`. The unscoped
`pocketbase-mcp` name is already owned by another package.

```sh
npx -y @malavmoristacknyu/pocketbase-mcp
```

Run it in write/admin mode only with a persistent confirmation secret and state
directory:

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=admin \
PB_MCP_CONFIRMATION_SECRET='replace-with-at-least-32-random-characters' \
PB_MCP_STATE_DIR=/absolute/private/path \
npx -y @malavmoristacknyu/pocketbase-mcp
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
instance may set `url`, `token` or `email`/`password`, and `mode`.
Keep this file private and out of version control if it contains credentials.

Other supported settings:

- `PB_MCP_MODE`: `readonly` (default), `write`, or `admin`
- `PB_MCP_ALLOW_REMOTE_WRITES`: set to `true` to allow `write` or `admin` on a non-localhost server
- `PB_MCP_TOOLSETS`: comma-separated toolsets; defaults to `core,schema,records`
- `PB_MCP_ALLOW_TOOLS`: optional comma-separated tool allowlist; exact names and `*`/`?` patterns are supported
- `PB_MCP_DENY_TOOLS`: optional comma-separated tool denylist; deny rules take precedence
- `PB_MCP_DISPOSABLE`: set to `true` to permit write-rule mutation tests for the default instance
- `PB_MCP_DATA_DIR`: local PocketBase project path for later dev tools
- `PB_MCP_STATE_DIR`: persistent audit and confirmation state directory; defaults to `~/.local/state/pocketbase-mcp`
- `PB_MCP_CONFIRMATION_SECRET`: stable secret of at least 32 characters, required for record deletes
- `PB_MCP_HTTP_TOKEN`: required bearer token for HTTP transport
- `PB_MCP_TRANSPORT`: `stdio` (default) or `http`
- `PB_MCP_HTTP_HOST`: HTTP bind host; default `127.0.0.1`
- `PB_MCP_HTTP_PORT`: HTTP port; default `8080`

The core toolset is always enabled. Credentials are not returned by tools or
logged. Grant only the access required, and do not point a future `admin` mode
at production.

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
      "args": ["-y", "@malavmoristacknyu/pocketbase-mcp"],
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
`filterParams`; record and schema outputs redact secret-like fields, are marked
as untrusted data, and are bounded to about 50,000 characters.

## Record write tools (M2)

Set `PB_MCP_MODE=write` to enable `pb_record_create`, `pb_record_update`,
`pb_record_delete`, `pb_records_bulk_update`, `pb_records_bulk_delete`, and
`pb_records_batch` for configured instances in write or admin mode.
`pb_records_import` creates records only and requires preview confirmation.
`pb_records_export` is read-only and writes redacted JSON or CSV into
`PB_MCP_DATA_DIR`. The handlers
enforce each selected instance's mode; writes to `_`
system collections require admin mode. Readonly instances do not permit writes.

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

Every attempted PocketBase record mutation is appended to `audit.jsonl` under
the state directory, with secret-like argument fields redacted. Keep the state
directory private. These confirmations help prevent mistakes, not a hostile
agent; MCP client approval and instance modes remain the actual security boundary.

`pb_records_batch` uses PocketBase's transactional batch API only. It checks
live `batch.enabled` and `batch.maxRequests` settings and never falls back to
separate writes. A batch that exceeds PocketBase's configured limit is rejected
to preserve atomicity; delete batches contain only deletes so their cascade
preview remains accurate. Enable batch support in PocketBase settings before
using this tool.

`pb_records_seed` creates fake records only in explicitly disposable instances
and base collections. It supports primitive fields and relations, is limited
to 1,000 records, and requires a dry-run or confirmation preview.

## Schema tools (M3)

Schema mutation tools require `PB_MCP_MODE=admin` and the `schema` toolset:

- Collection: `pb_collection_create`, `pb_collection_update`,
  `pb_collection_delete`, `pb_collection_truncate`
- Fields: `pb_field_add`, `pb_field_update`, `pb_field_remove`
- Indexes: `pb_index_add`, `pb_index_remove`
- Views and schema: `pb_view_preview`, `pb_schema_export`,
  `pb_schema_diff`, `pb_schema_import`

All schema mutations accept `dry_run`. Collection and field updates preserve
existing field IDs; replacing a collection's `fields` array drops fields omitted
from the replacement. Field removal, field type changes, collection deletion,
truncation, index removal, and schema import with `deleteMissing` require
confirmation and preview loss counts. Automatic backups default to enabled for
destructive schema operations and can be explicitly disabled with
`create_backup:false`.

## Auth, rules, and file tools (M4)

Enable the `auth`, `rules`, and `files` toolsets to expose:

- Auth: `pb_auth_methods`, `pb_user_create`, `pb_user_update`, email request
  actions, `pb_oauth2_providers_list`, confirmation actions, OTP request/authentication, auth refresh,
  external-auth list/unlink, and confirmation-gated impersonation
- Rules: `pb_rules_get`, `pb_rules_set`, `pb_rules_audit`, `pb_rules_test`
- Files: `pb_file_upload`, `pb_file_url`, `pb_file_download`, `pb_file_remove`

Auth user writes allow write/admin mode except `_superusers`, which require
admin mode. Impersonation and external-auth unlink are admin/destructive flows
with one-time confirmation. `pb_user_impersonate` is the only M4 tool that
returns a token; its token is short-lived and must not be logged or forwarded.

File paths are restricted to resolved paths inside `PB_MCP_DATA_DIR`. Symlinks
and traversal outside that directory are rejected. Downloads use exclusive
creation and do not overwrite existing files. File removal and protected-file
URL generation use confirmation or internal PocketBase file tokens as applicable.

## Admin tools (M5)

Enable the `admin` toolset for settings, logs, crons, and backups. Enable the
`sql` toolset separately for `pb_sql_query`.

- Settings: `pb_settings_get`, `pb_settings_update`,
  `pb_settings_test_email`, `pb_settings_test_s3`
- Logs: `pb_logs_list`, `pb_log_get`, `pb_logs_stats`, `pb_logs_truncate`
- Crons: `pb_crons_list`, `pb_cron_run`
- SQL: `pb_sql_query`
- Backups: `pb_backups_list`, `pb_backup_create`, `pb_backup_download`,
  `pb_backup_upload`, `pb_backup_restore`, `pb_backup_delete`

Secret-like settings are redacted and redacted placeholders are rejected on
updates. Log truncation, SQL execution, backup restore/delete, and backup upload
are confirmation-gated. SQL previews include the complete query and do not
treat a `SELECT` prefix as authorization. Backup files are restricted to
`PB_MCP_DATA_DIR`; restore waits briefly for PocketBase health to recover.

## Dev tools, resources, prompts, and HTTP (M6)

Enable the `dev` toolset for `pb_types_generate`, `pb_migration_create`,
`pb_migrations_list`, `pb_hook_scaffold`, `pb_hooks_list`, `pb_client_snippet`,
`pb_realtime_watch`, and `pb_docs_search`.
`pb_realtime_watch` subscribes to a collection or record for at most 60 seconds,
caps returned events, and unsubscribes automatically. System collections cannot
be watched. Dev file writes
stay inside `PB_MCP_DATA_DIR`; existing migration and hook files require
confirmation to overwrite.

MCP resources expose live instance schema, collection, rules, and filter syntax
data. Prompts provide schema, security, debugging, migration, and query
workflows.

Streamable HTTP is optional:

```sh
PB_MCP_TRANSPORT=http \
PB_MCP_HTTP_HOST=127.0.0.1 \
PB_MCP_HTTP_PORT=8080 \
PB_MCP_HTTP_TOKEN='replace-with-a-long-random-secret' \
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

Mount private state and allowed file directories explicitly when using writes:

```sh
docker run --rm \
  -v /absolute/private-state:/state \
  -v /absolute/pocketbase-project:/workspace \
  -e PB_MCP_STATE_DIR=/state \
  -e PB_MCP_DATA_DIR=/workspace \
  -e PB_MCP_CONFIRMATION_SECRET=replace-with-at-least-32-random-characters \
  ...
```

## Security

- Do not point `admin` mode or the SQL toolset at production.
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
