# PocketBase Admin MCP (`pocketbase-admin-mcp`)

A safety-first Model Context Protocol (MCP) server for inspecting, developing, and operating **PocketBase v0.43.3+** backends from Claude Desktop, Claude Code, Cursor, VS Code, or custom MCP clients.

It exposes **84 tools, 4 live resources, and 6 workflow prompts** with defense-in-depth guardrails:
- **Read-only by default** (`readonly` mode, minimal `core,schema,records` toolsets enabled out of the box).
- **Two-step HMAC confirmation tokens** for destructive mutations, schema/rule exposure, SQL queries, and mutating custom routes (protects against model mistakes and argument drift; not a substitute for human approval in your MCP client).
- **Automatic pre-destructive backups** before risky schema changes (`pb_collection_delete`, `pb_collection_truncate`, `pb_field_remove`, destructive `pb_field_update`, `pb_index_remove`, `pb_schema_import`).
- **Sensitive field & data protection**: hidden/secret fields are blocked in filters/sorts (`_superusers` filters/sorts are also blocked in `readonly` mode), schema `hidden: true` fields are stripped from record responses and exports, secret-like keys are redacted from tool/resource outputs, and file access is sandboxed to `PB_MCP_DATA_DIR` (or per-instance directories).
- **Tamper-evident JSONL audit log** (`audit.jsonl`) recording mutations and policy denials.
- **First-class TypeScript & Go (`v0.43+`) workflow**: built-in TypeScript (`pocketbase-typegen`-style) and Go `core.BaseRecordProxy` type generation, Go `m.Register` migration export, and safe testing of custom `pb_hooks` / Go `se.Router` endpoints (`pb_custom_send`).

## Contents

- [Requirements](#requirements)
- [Quickstart](#quickstart)
- [MCP client configuration (`mcp.json`)](#mcp-client-configuration)
- [Example prompts to try](#example-prompts-to-try)
- [Configuration](#configuration)
- [Toolsets and access modes](#toolsets-and-access-modes)
- [Tools reference](#tools-reference)
  - [Read-only tools](#read-only-tools)
  - [Record operations](#record-operations)
  - [Schema tools](#schema-tools)
  - [Auth, rules, and file tools](#auth-rules-and-file-tools)
  - [Admin and SQL tools](#admin-and-sql-tools)
  - [Developer & Go tools](#developer--go-tools)
- [Resources and prompts](#resources-and-prompts)
- [Using with Go-extended PocketBase](#using-with-go-extended-pocketbase)
- [Troubleshooting & FAQ](#troubleshooting--faq)
- [Docker](#docker)
- [Security](#security)
- [Run from source & tests](#run-from-source--tests)
- [License](#license)

## Requirements

- **Node.js 24+**
- **PocketBase server 0.43.3+**

> **Note on PocketBase versions:** Active PocketBase development moved to [`ganigeorgiev.com/pocketbase/pocketbase`](https://ganigeorgiev.com/pocketbase/pocketbase). Modern PocketBase uses collection `fields` arrays (not legacy `schema`) and stores admins in `_superusers` (not `admins`).

## Quickstart

1. **Get a superuser credential** from your PocketBase instance:
   - **Recommended:** In PocketBase Dashboard, go to **Collections → `_superusers`**, open your superuser record, click **Impersonate**, and copy the generated token (`PB_TOKEN`). (Impersonation tokens cannot be renewed; MFA logins require a token.)
   - **Alternative:** Use your superuser email and password (`PB_EMAIL` + `PB_PASSWORD`).
2. *(Optional, needed for `write` / `admin` modes)* **Generate a 32+ character confirmation secret**:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Add `pocketbase-admin-mcp` to your client's `mcp.json`** using `npx -y pocketbase-admin-mcp@0.2.2` (pinning a version is recommended; the npm package name is `pocketbase-admin-mcp`, while its installed CLI binary is `pocketbase-mcp`).
4. **Windows path note:** In `mcp.json` on Windows, use forward slashes (`C:/Users/you/pb-mcp-data`) or escaped backslashes (`C:\\Users\\you\\pb-mcp-data`). `PB_MCP_STATE_DIR` defaults to `~/.local/state/pocketbase-mcp` (`%USERPROFILE%\.local\state\pocketbase-mcp` on Windows).

### Package CLI usage

```sh
# Read-only inspection against local PocketBase
npx -y pocketbase-admin-mcp@0.2.2
```

Run in `write` or `admin` mode only with a persistent `PB_MCP_CONFIRMATION_SECRET` and `PB_MCP_STATE_DIR`:

```sh
PB_URL=http://127.0.0.1:8090 \
PB_TOKEN=your-superuser-token \
PB_MCP_MODE=admin \
PB_MCP_CONFIRMATION_SECRET='replace-with-at-least-32-random-characters' \
PB_MCP_STATE_DIR=/absolute/private/path \
npx -y pocketbase-admin-mcp
```

## MCP client configuration

Claude Desktop, Claude Code, Cursor, and VS Code (`.vscode/mcp.json` uses `"servers"` instead of `"mcpServers"`) can start the server over stdio.

### Single instance (`mcp.json`)

Minimal read-only configuration:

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

For full local `admin` and `dev` access, also set `PB_MCP_TOOLSETS`, `PB_MCP_DATA_DIR`, `PB_MCP_STATE_DIR`, and `PB_MCP_CONFIRMATION_SECRET`:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "npx",
      "args": ["-y", "pocketbase-admin-mcp"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_EMAIL": "admin@example.com",
        "PB_PASSWORD": "your-superuser-password",
        "PB_MCP_MODE": "admin",
        "PB_MCP_TOOLSETS": "all",
        "PB_MCP_DATA_DIR": "/absolute/path/to/pocketbase-mcp-data",
        "PB_MCP_STATE_DIR": "/absolute/private/state",
        "PB_MCP_CONFIRMATION_SECRET": "replace-with-at-least-32-random-characters"
      }
    }
  }
}
```

### Multiple instances (`mcp.json` + `PB_MCP_CONFIG`)

Keep `default` (typically your local dev server) in `mcp.json` `env`, and point `PB_MCP_CONFIG` to a private JSON file defining additional named instances:

`mcp.json`:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "npx",
      "args": ["-y", "pocketbase-admin-mcp"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_TOKEN": "local-superuser-token",
        "PB_MCP_MODE": "admin",
        "PB_MCP_TOOLSETS": "all",
        "PB_MCP_DATA_DIR": "/absolute/path/to/pocketbase-mcp-data",
        "PB_MCP_STATE_DIR": "/absolute/private/state",
        "PB_MCP_CONFIRMATION_SECRET": "replace-with-at-least-32-random-characters",
        "PB_MCP_CONFIG": "/absolute/private/pocketbase-instances.json"
      }
    }
  }
}
```

`/absolute/private/pocketbase-instances.json`:

```json
{
  "instances": {
    "staging": {
      "url": "https://staging.example.com",
      "token": "staging-superuser-token",
      "mode": "readonly",
      "disposable": true
    },
    "production": {
      "url": "https://pb.example.com",
      "token": "prod-superuser-token",
      "mode": "readonly",
      "allowTools": ["pb_health", "pb_overview", "pb_collections_list", "pb_records_*"],
      "denyTools": ["*_delete", "*_batch"],
      "disposable": false
    }
  }
}
```

Tools default to `"default"`, or accept `"instance": "staging"` / `"instance": "production"` (see `pb_instances_list`). If a remote named instance uses `write` or `admin` mode, also set `"PB_MCP_ALLOW_REMOTE_WRITES": "true"` in `env`.

### Local repository checkout

When developing from a local checkout, replace `npx` in `mcp.json` with `node`:

```json
{
  "mcpServers": {
    "pocketbase": {
      "command": "node",
      "args": ["/absolute/path/to/pocketbase-admin-mcp/dist/index.js"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "PB_TOKEN": "your-superuser-token",
        "PB_MCP_MODE": "readonly"
      }
    }
  }
}
```

## Example prompts to try

Once connected in Claude or Cursor, you can ask:
- *"Check `pb_health` and give me a `pb_overview` of my PocketBase collections and relations."*
- *"Audit all API rules with `pb_rules_audit` and flag any public write access or missing `@request.auth` checks."*
- *"Generate TypeScript types for `posts` and `users`, or Go `core.BaseRecordProxy` structs for my Go backend."*
- *"Convert my live `posts` collection schema into a PocketBase v0.43+ Go `m.Register` migration."*
- *"Add an `author` relation field to `posts` pointing to `users` (preview with `dry_run` first)."*
- *"Smoke-test my custom `/api/custom/summary` route as user `RECORD_ID` using `pb_custom_send`."*

## Configuration

The `default` instance is configured through `PB_URL` and either `PB_TOKEN` or
the pair `PB_EMAIL` and `PB_PASSWORD`. Do not set both authentication methods.
`PB_URL` defaults to `http://127.0.0.1:8090`. A named instance can override the
default mode and can use a token or email/password pair.

### Multiple instances config schema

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

Each named instance may set `url`, `token` or `email`/`password`, `mode`,
`dataDir`, `allowTools`, `denyTools`, and `disposable`. Instance names may
contain letters, numbers, `_`, and `-`. Keep this file private and out of
version control if it contains credentials. Relative paths in `PB_MCP_CONFIG`
(`dataDir`) are resolved from the config file directory, and `PB_MCP_CONFIG` /
`PB_MCP_DATA_DIR` are resolved from the server's working directory.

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
| `PB_MCP_DATA_DIR` | unset | Dedicated local subdirectory (separate from your PocketBase project root) for import/export files, file tools, backups, migrations, hooks, and generated type/migration files. |
| `PB_MCP_STATE_DIR` | `~/.local/state/pocketbase-mcp` | Persistent directory for confirmation state and the mutation audit log (`audit.jsonl`). Keep it private and stable. |
| `PB_MCP_CONFIRMATION_SECRET` | unset | Stable secret of at least 32 characters for signed destructive-operation confirmations. |
| `PB_MCP_TRANSPORT` | `stdio` | Server transport: `stdio` or `http`. |
| `PB_MCP_HTTP_HOST` | `127.0.0.1` | HTTP bind host; only `localhost`, `127.0.0.1`, or `::1` are accepted. |
| `PB_MCP_HTTP_PORT` | `8080` | HTTP port, from 1 through 65535. |
| `PB_MCP_HTTP_TOKEN` | unset | Required bearer token (at least 32 characters) when using HTTP transport. |

## Toolsets and access modes

A tool must be in an enabled toolset and allowed by the global and per-instance
tool policies. The `core` toolset is always enabled. Tool availability also
depends on the selected instance's access mode.

| Toolset | Provides |
| --- | --- |
| `core` | Health checks, instance listing, and backend overview. Always enabled. |
| `schema` | Collection inspection, schema changes, indexes, and schema import/export. |
| `records` | Record queries, CRUD, batch/bulk operations, import/export, and seeding. |
| `auth` | Auth methods, user lifecycle, OTP, OAuth2 provider listing, and external auth. |
| `rules` | Collection rule inspection, updates, auditing, and tests. |
| `files` | Record file upload, URL generation, download, and removal. |
| `admin` | Settings, logs, cron jobs, and backups. |
| `sql` | Raw SQL query (`pb_sql_query`) and view SQL preview (`pb_view_preview`); enabled separately from `admin` and `schema`. |
| `dev` | Type generation (TypeScript/Go), JS/Go migration tools, hook scaffolding/discovery, custom endpoint calls (`pb_custom_send`), SDK snippets, realtime watch, and documentation search. |

| Mode | PocketBase access |
| --- | --- |
| `readonly` | Read-only PocketBase operations. Some tools can still write local output files under `PB_MCP_DATA_DIR`. |
| `write` | Permits non-admin record, auth user, rule, file, and custom-route writes. Admin-only operations and protected `_` system collections remain blocked. |
| `admin` | Permits admin-only operations, including schema changes, settings/logs/backups/SQL, `pb_user_impersonate`, `pb_external_auth_unlink`, JS migration/hook writing, and supported superuser/system-collection operations. |

### Mode comparison at a glance

| Capability | `readonly` | `write` | `admin` |
| --- | :---: | :---: | :---: |
| Health, schema inspection, record reads (except `_superusers` filter/sort), rule audit | Yes | Yes | Yes |
| TS/Go typegen, Go migration export, SDK snippets, realtime watch | Yes | Yes | Yes |
| Record export (`pb_records_export`), public/protected file download | Yes | Yes | Yes |
| Record create/update/delete, import, batch, file upload/remove | No | Yes | Yes |
| User CRUD, verification/reset/OTP flows, collection rules updates | No | Yes | Yes |
| Custom route GET/HEAD as guest | Yes | Yes | Yes |
| Custom route mutations or `authAs: "user"` (`pb_custom_send`) | No | Yes | Yes |
| `_superusers` writes, `pb_user_impersonate`, `pb_external_auth_unlink`, `authAs: "superuser"` | No | No | Yes |
| Schema mutations, `pb_schema_export`, `pb_schema_diff` | No | No | Yes |
| Settings, Apple secret, logs, crons, backups, SQL (`pb_sql_query`, `pb_view_preview`) | No | No | Yes |
| Write JS migrations/hooks (`pb_migration_create`, `pb_hook_scaffold`) | No | No | Yes |

### Access-level CLI examples

`PB_MCP_TOOLSETS=all` enables every toolset; the selected `PB_MCP_MODE`
still limits which operations those tools may perform.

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

Toolsets do not grant permissions by themselves: for example, enabling `schema`
does not permit schema changes unless the selected instance is in `admin` mode.
Remote instances default to `readonly`; write and admin modes for remote URLs
require `PB_MCP_ALLOW_REMOTE_WRITES=true`.

### Individual tool policies

Use `PB_MCP_ALLOW_TOOLS` and `PB_MCP_DENY_TOOLS` to restrict registration and
calls. Both accept comma-separated exact tool names or `*`/`?` patterns.
Deny rules take precedence over allow rules.

```sh
PB_MCP_ALLOW_TOOLS='pb_health,pb_overview,pb_records_*' \
PB_MCP_DENY_TOOLS='pb_record_delete,pb_records_batch' \
npm start
```

Named instances can also set `allowTools` and `denyTools` inside `PB_MCP_CONFIG`.

### Streamable HTTP transport (optional)

Stdio is the default. To expose a local Streamable HTTP endpoint instead:

```sh
PB_MCP_TRANSPORT=http \
PB_MCP_HTTP_HOST=127.0.0.1 \
PB_MCP_HTTP_PORT=8080 \
PB_MCP_HTTP_TOKEN='replace-with-at-least-32-random-characters' \
npm start
```

The endpoint is `http://127.0.0.1:8080/mcp`. `Host` and `Origin` headers are
restricted to localhost names, non-loopback `PB_MCP_HTTP_HOST` bindings are
rejected, and every request requires `Authorization: Bearer <PB_MCP_HTTP_TOKEN>`.

## Tools reference

### Read-only tools

- **Core (`core`):** `pb_health`, `pb_instances_list`, `pb_overview`
- **Schema (`schema`):** `pb_collections_list`, `pb_collection_get`, `pb_collection_scaffolds`
- **Records (`records`):** `pb_records_list`, `pb_record_get`, `pb_record_first`, `pb_records_count`

Record filters support PocketBase `{:placeholder}` parameters through
`filterParams`; `filter` and `sort` reject references to hidden or secret-named
fields (including case-insensitive collection names, `@collection` alias
modifiers, relation/back-relation traversals, `filterParams` substitution, `//`
comments, and unresolvable collections or paths) across record queries, exports,
and bulk operations, and `readonly` mode blocks filtering or sorting
`_superusers`. Schema `hidden: true` fields are stripped from record responses
(including `expand` and expanded hidden relation fields) and exports; other
secret-like fields are redacted, marked as untrusted data, and bounded to about
50,000 characters.

### Record operations

Set `PB_MCP_MODE=write` (or `admin`) to enable `pb_record_create`, `pb_record_update`,
`pb_record_delete`, `pb_records_bulk_update`, `pb_records_bulk_delete`,
`pb_records_batch`, `pb_records_import`, and `pb_records_seed` (disposable
instances only). `pb_records_export` works in `readonly` mode, writes redacted
JSON or CSV into `PB_MCP_DATA_DIR` (neutralizing spreadsheet formula prefixes on
strings), and cannot target `pb_hooks`, `pb_migrations`, or `pb_data`. Writes to
`_` system collections require `admin` mode, and `_superusers` writes or auth-collection
credential/email updates (`password`, `email`, `verified`, etc.) via `pb_record_create`,
`pb_record_update`, or `pb_records_batch` also require confirmation.

Delete tools first return an impact preview and a five-minute, HMAC-signed
`confirm_token` bound to the instance, arguments, and preview counts. Cascade
previews include cascaded record counts and file references; previews above
10,000 records are refused rather than reported incompletely.

Bulk record tools use placeholder filter expressions and PocketBase's
transactional batch API (`pb_records_batch` never falls back to separate writes).
Both `pb_records_bulk_update` and `pb_records_bulk_delete` preview matched
record IDs and require confirmation. Delete batches contain only deletes so
cascade previews stay accurate.

`pb_records_seed` creates fake records only in explicitly `disposable: true`
instances and base collections (primitive fields, selects, and relations; max
1,000 records; requires dry-run or confirmation).

#### Import and export file formats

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

The format can be supplied explicitly or inferred from the `.json` or `.csv` file
extension (other extensions are rejected, and invalid JSON errors do not echo
file contents). Import and export files are limited to 10 MB and must resolve
inside the instance's `PB_MCP_DATA_DIR`. Imports use PocketBase's transactional
batch API, so batch support must be enabled and the batch must fit
`batch.maxRequests`. Exports are limited to 10,000 matching records, strip
schema-hidden fields, redact secret-like keys, and never overwrite an existing
output file.

#### Confirmation flow

For a confirmation-gated operation, call the tool once to receive an impact
preview and a five-minute, single-use `confirm_token`, then call the same tool
again with that `confirm_token` and identical arguments.

Confirmation-gated tools:
- **Records:** `pb_record_delete`, `pb_records_bulk_update`, `pb_records_bulk_delete`, `pb_records_import`, `pb_records_seed`, delete batches in `pb_records_batch`, `_superusers` writes in `pb_record_create`, `pb_record_update`, and `pb_records_batch`, and credential/email/verification updates on auth collections in `pb_record_update` and `pb_records_batch` (`update`/`upsert`).
- **Schema:** `pb_collection_delete`, `pb_collection_truncate`, `pb_field_remove`, `pb_field_update` (type changes, unhiding hidden fields, or constraint narrowing), `pb_index_remove`, `pb_schema_import` (with `deleteMissing`, rule changes, newly public/unauthenticated rules, `viewQuery` changes, unhiding hidden fields, or constraint narrowing), `pb_collection_update` (field removals, unhiding hidden fields, constraint narrowing, rule changes, or `viewQuery` changes), and `pb_collection_create` (opening public/unauthenticated rules or defining a `viewQuery`).
- **Auth, rules & files:** `pb_user_confirm_verification`, `pb_user_confirm_password_reset`, `pb_user_request_email_change`, `pb_user_confirm_email_change`, `pb_user_auth_otp`, `pb_user_impersonate`, `pb_external_auth_unlink`, `_superusers` writes in `pb_user_create` / `pb_user_update`, auth credential/email/verification updates in `pb_user_update`, `pb_rules_set` (any rule change), and `pb_file_remove`.
- **Admin & SQL:** `pb_settings_update` (sensitive settings including `meta`, `rateLimits`, `trustedProxy`, `logs`, `smtp`, `s3`, `oauth2`, `mfa`, `otp`, `auth`, `password`, `secret`, `token`, `email`, `backup`, `cors`, `batch`, and `security`), `pb_settings_generate_apple_secret`, `pb_logs_truncate`, `pb_cron_run`, `pb_sql_query`, `pb_view_preview`, `pb_backup_download` (when overwriting an existing file), `pb_backup_upload` (overwrite), `pb_backup_restore`, and `pb_backup_delete`.
- **Dev & custom routes:** `pb_migration_create`, `pb_hook_scaffold` (both initial creation and overwrites), and `pb_custom_send` (mutating HTTP methods `POST`, `PUT`, `PATCH`, `DELETE`).

### Schema tools

These tools require `PB_MCP_MODE=admin` and the `schema` toolset (the
read-only inspection tools `pb_collections_list`, `pb_collection_get`, and
`pb_collection_scaffolds` are available in `readonly`):

- **Collection:** `pb_collection_create`, `pb_collection_update`,
  `pb_collection_delete`, `pb_collection_truncate`
- **Fields:** `pb_field_add`, `pb_field_update`, `pb_field_remove`
- **Indexes:** `pb_index_add`, `pb_index_remove`
- **Schema export & diff:** `pb_schema_export`, `pb_schema_diff`, `pb_schema_import` (`pb_view_preview` also requires `sql` toolset + `confirm_token` and blocks internal system tables)

All schema mutations accept `dry_run`. Creating a collection that opens a rule
to public or unauthenticated access (`""`, tautologies such as `id != ''` /
`1 = 1` / `true`, `@request.auth.id = ''`, or `||` branches without
`@request.auth`), or changing any rule in `pb_collection_update` /
`pb_schema_import`, requires `confirm_token`. `pb_collection_create`,
`pb_collection_update`, and `pb_schema_import` also block system tables in
`viewQuery` and require `confirm_token` for `viewQuery` definitions/changes.
Collection and field updates preserve existing field IDs; replacing a
collection's `fields` array drops omitted fields. Field removal, field type
changes, unhiding a `hidden: true` field, narrowing field constraints
(`maxSelect`, `max`, `min`, `onlyInt`, or removing `values`), collection
deletion, truncation, index removal, and schema import with `deleteMissing`
require confirmation and preview loss/exposure details (`pb_collection_truncate`
and `pb_collection_delete` include `cascadeDelete` child counts). Automatic
pre-change backups default to enabled for destructive schema operations
(`create_backup: false` disables).

### Auth, rules, and file tools

Enable the `auth`, `rules`, and `files` toolsets to expose:

- **Auth:** `pb_auth_methods`, `pb_oauth2_providers_list`, `pb_user_create`,
  `pb_user_update`, `pb_user_request_verification`,
  `pb_user_confirm_verification`, `pb_user_request_password_reset`,
  `pb_user_confirm_password_reset`, `pb_user_request_email_change`,
  `pb_user_confirm_email_change`, `pb_user_request_otp`, `pb_user_auth_otp`,
  `pb_auth_refresh`, `pb_external_auths_list`, `pb_external_auth_unlink`, and
  `pb_user_impersonate`
- **Rules:** `pb_rules_get`, `pb_rules_set`, `pb_rules_audit`, `pb_rules_test`
- **Files:** `pb_file_upload`, `pb_file_url`, `pb_file_download`, `pb_file_remove`

Auth user writes allow write/admin mode except `_superusers` management,
`pb_user_impersonate`, and `pb_external_auth_unlink`, which require `admin` mode.
`_superusers` changes, auth user credential/email/verification updates,
verification confirmation, password-reset confirmation, email-change
request/confirmation, OTP authentication, impersonation, external-auth unlink,
and any rule change in `pb_rules_set` require confirmation. `pb_rules_audit`
flags public, tautological (`id != ''`, `1 = 1`), guest-only
(`@request.auth.id = ''`), and unauthenticated rules (including `||` branches
lacking `@request.auth`), including `publicManageRule` on auth collections.
`pb_rules_test` runs real requests as a guest unless `asUser: {collection, id}`
is provided; `recordId` selects the record to view, update, or delete.
`pb_user_impersonate` is the only tool in this group that returns an auth token
(short-lived, must not be logged or forwarded).

File paths are restricted to resolved paths inside the instance's
`PB_MCP_DATA_DIR` outside PocketBase reserved directories at any segment
(`pb_hooks`, `pb_migrations`, `pb_data`); symlinks, traversal, and pointing
`PB_MCP_DATA_DIR` inside or over a PocketBase `pb_data` / nested `pb_*` tree
are rejected. Downloads never overwrite existing files (`pb_file_download` and
`pb_backup_download` restrict redirects to the same origin or non-private
`https://` hosts, enforce a 500 MB stream cap, and scrub `?token=` parameters
from errors).
`pb_file_url` builds unauthenticated public URLs only; use `pb_file_download`
with `protected: true` for private files.

### Admin and SQL tools

Enable the `admin` toolset for settings, logs, crons, and backups (all require
`PB_MCP_MODE=admin`). Enable the `sql` toolset separately for `pb_sql_query` and
`pb_view_preview`.

- **Settings:** `pb_settings_get`, `pb_settings_update`,
  `pb_settings_test_email`, `pb_settings_test_s3`,
  `pb_settings_generate_apple_secret`
- **Logs:** `pb_logs_list`, `pb_log_get`, `pb_logs_stats`, `pb_logs_truncate`
- **Crons:** `pb_crons_list`, `pb_cron_run` (requires confirmation)
- **SQL:** `pb_sql_query`, `pb_view_preview` (both require `sql` toolset and confirmation)
- **Backups:** `pb_backups_list`, `pb_backup_create`, `pb_backup_download` (overwriting requires confirmation),
  `pb_backup_upload`, `pb_backup_restore`, `pb_backup_delete`

Secret-like settings are redacted and `[REDACTED]` placeholders are rejected on
updates. `pb_settings_generate_apple_secret` returns a generated Apple OAuth2
client secret JWT once when confirmed. SQL previews always display the full
query regardless of leading `SELECT` keywords. Backup files must stay in
`PB_MCP_DATA_DIR` outside reserved PocketBase directories; `pb_backup_restore`
waits briefly for PocketBase health to recover.

### Developer & Go tools

Enable the `dev` toolset for `pb_types_generate`, `pb_go_migration_generate`,
`pb_migration_create`, `pb_migrations_list`, `pb_hook_scaffold`, `pb_hooks_list`,
`pb_custom_send`, `pb_client_snippet`, `pb_realtime_watch`, and `pb_docs_search`.

- `pb_types_generate` supports `language: "typescript"` (`pocketbase-typegen`-style `Collections`, `*Record`, `*Response<Texpand>`, `TypedPocketBase`, `select` literal unions, `GeoPoint`) and `language: "go"` (PocketBase `v0.43+` `core.BaseRecordProxy` wrappers, collection/field/`select` constants, and optional DTO structs).
- `pb_go_migration_generate` converts live collection schemas into PocketBase `v0.43+` Go migrations (`m.Register`), preserving collection/field IDs, rules, and indexes.
- `pb_custom_send` calls custom `pb_hooks` or Go `se.Router` routes with `authAs: "guest" | "user" | "superuser"` (`read` for guest GET/HEAD, `write` for `user` or mutating methods, `admin` for `superuser`) while blocking built-in `/api/*` and `/_` endpoints; mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) require confirmation.
- `pb_client_snippet` supports `target: "js" | "go"`, and `pb_docs_search` indexes REST/JS APIs and PocketBase Go framework documentation.
- `pb_realtime_watch` subscribes to a collection or record for up to 60 seconds (default 5s, max 200 events / default 50), unsubscribes automatically, and blocks system collections by both name and ID.

Dev file writes stay inside the instance's `PB_MCP_DATA_DIR` (isolated per
instance when multiple instances are configured). `pb_migrations_list` and
`pb_hooks_list` accept `instance`, and `pb_migration_create` and
`pb_hook_scaffold` require `admin` mode and confirmation for initial creation
(and hook overwrites). Existing migrations are never overwritten;
`pb_types_generate` and `pb_go_migration_generate` block reserved directories
(`pb_hooks`, `pb_migrations`, `pb_data`) at any path segment and only overwrite
files carrying the tool's generated header.

## Resources and prompts

MCP resources follow the matching toolsets (`schema`, `rules`) and tool policies,
and redact secret-like fields:

| Resource | URI | Description |
| --- | --- | --- |
| PocketBase filter syntax | `pocketbase://guides/filter-syntax` | Canonical `{:placeholder}` filter examples |
| PocketBase instance schema | `pocketbase://{instance}/schema` | Live collection definitions for an instance |
| PocketBase collection | `pocketbase://{instance}/collections/{name}` | Single collection definition |
| PocketBase rules | `pocketbase://{instance}/rules` | List/view/create/update/delete rules per collection |

Built-in MCP prompts:

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `design_schema` | `requirements`, `instance?` | Design collections and relations safely |
| `security_review` | `instance?` | Audit rules, personal data exposure, and settings |
| `debug_api_error` | `status?`, `message` | Diagnose PocketBase HTTP/SDK errors safely |
| `write_migration` | `description`, `target?` (`js` \| `go`), `instance?` | Author a JS or Go migration with up/down logic |
| `write_go_hook` | `description`, `kind?` (`route` \| `hook` \| `cron`), `instance?` | Author PocketBase v0.43+ Go `core.App` hooks/routes/crons |
| `optimize_query` | `collection`, `query?` | Optimize filters, indexes, fields, and expansion |

## Using with Go-extended PocketBase

When building a custom PocketBase server in Go (`v0.43+`):

1. Enable `PB_MCP_TOOLSETS=all` (or include `dev`, `admin`, `sql`) against your local dev instance.
2. Generate typed Go wrappers and field constants with `pb_types_generate` (`language: "go"`, `goStyle: "proxy" | "struct" | "both"`).
3. Export live Admin UI or MCP schema changes into Go migrations via `pb_go_migration_generate`.
4. Smoke-test custom Go `se.Router` endpoints as `guest`, impersonated `user`, or `superuser` using `pb_custom_send`, inspect Go cron jobs via `pb_crons_list` / `pb_cron_run`, and inspect handler logs via `pb_logs_list`.

## Troubleshooting & FAQ

- **"`batch` is disabled" on `pb_records_import`, `pb_records_bulk_*`, `pb_records_batch`, or `pb_records_seed`:**
  PocketBase disables batch requests by default. Open PocketBase Dashboard → **Settings → Application → Batch API** (or use `pb_settings_update`) to enable batch requests and set `maxRequests`. These tools never fall back to non-atomic writes.
- **Confirmation-gated tool rejects call because `PB_MCP_CONFIRMATION_SECRET` is missing:**
  Set a persistent 32+ character `PB_MCP_CONFIRMATION_SECRET` (and stable `PB_MCP_STATE_DIR`) in your `mcp.json` `env`. First call returns a preview and `confirm_token`; pass that token back in a second call with identical arguments.
- **Remote PocketBase URL or write mode rejected at startup:**
  Non-loopback servers must use `https://`, and non-loopback instances in `write` or `admin` mode additionally require `PB_MCP_ALLOW_REMOTE_WRITES=true`.
- **Filter or sort rejected for a hidden, secret-named, or unresolvable field:**
  Record queries, exports, and bulk operations block filters and sorts referencing hidden schema fields (`hidden: true`), secret-like names (`password`, `token`, `secret`, etc.), or unresolvable collections and field paths to prevent inference attacks.
- **`pb_types_generate` / `pb_records_export` / file tools complain about `PB_MCP_DATA_DIR` or reserved folders:**
  Point `PB_MCP_DATA_DIR` at a dedicated MCP directory *outside* your PocketBase `pb_data`, `pb_hooks`, and `pb_migrations` folders when writing files locally (`pb_types_generate` and `pb_go_migration_generate` can also omit `outputPath` to return code inline).

## Docker

Build the image and run over stdio. Host networking (Linux) lets the container
reach PocketBase on `127.0.0.1`; otherwise use an HTTPS `PB_URL`. HTTP transport
binds to loopback inside the container, so `-p` port publishing is not
supported.

```sh
docker build -t pocketbase-mcp .
docker run -i --rm --network host \
  -e PB_URL=http://127.0.0.1:8090 \
  -e PB_TOKEN=your-superuser-token \
  pocketbase-mcp
```

Mount private state and a dedicated MCP data subdirectory explicitly when using
file or write tools:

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

- Do not point `admin` mode or the `sql` toolset at production.
- Point `PB_MCP_DATA_DIR` at a dedicated subdirectory separate from your
  PocketBase project root (`pb_data`, `pb_hooks`, `pb_migrations`). When
  multiple instances are configured, set a per-instance `dataDir` in
  `PB_MCP_CONFIG` or let the server isolate each instance under
  `<PB_MCP_DATA_DIR>/instances/<name>`.
- Keep `PB_MCP_CONFIRMATION_SECRET` and `PB_MCP_STATE_DIR` private and stable.
  Every attempted mutation and policy denial is appended to
  `PB_MCP_STATE_DIR/audit.jsonl` with secret-like arguments redacted.
- Confirmation tokens are not human approval: `confirm_token` is returned to
  the model to bind a preview to exact arguments and prevent accidental mistakes.
  The model itself can send `confirm_token` back, so require manual tool-call
  approval in your MCP client (and MCP elicitation where supported) for SQL,
  code generation (`pb_migration_create`, `pb_hook_scaffold`), backup restores,
  deletes, and credential updates, alongside `PB_MCP_MODE`.
- `PB_MCP_ALLOW_REMOTE_WRITES` checks only the configured URL hostname: an SSH
  or port-forwarded tunnel bound to `localhost` / `127.0.0.1` / `::1` pointing
  at a remote server is treated as local.
- With the `dev` toolset enabled in `readonly` mode, `pb_custom_send` permits
  guest `GET` and `HEAD` requests, so custom `GET` routes with side effects
  would run.
- `pb_user_impersonate` and `pb_settings_generate_apple_secret` are the only
  tools that return credentials intentionally; treat their outputs as sensitive.
- HTTP transport binds loopback only and validates `Host`, `Origin`, and bearer auth.
- To report a security issue privately, see [SECURITY.md](SECURITY.md).

## Run from source & tests

```sh
npm ci
npm run build
npm start
```

Run the test suite (unit tests + live PocketBase v0.43.3 integration tests):

```sh
npm run test:unit
npm run test:integration
npm test
```

The integration suite downloads PocketBase v0.43.3 from
`ganigeorgiev.com`, verifies its published SHA-256 checksum, starts a temporary
local server, and tests the MCP server end-to-end with `@modelcontextprotocol/client`.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
