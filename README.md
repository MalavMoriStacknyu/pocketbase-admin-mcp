# PocketBase MCP

An MCP server for inspecting and operating PocketBase. This build completes M0
and M1 and exposes only readonly health, schema, and record-inspection tools.
Mutating and administrative tools are withheld until their required safety
controls are implemented.

## Requirements

- Node.js 20+
- PocketBase server 0.43.3+

## Run locally

```sh
npm ci
npm run build
npm start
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
- `PB_MCP_TOOLSETS`: comma-separated toolsets; defaults to `core,schema,records`
- `PB_MCP_DATA_DIR`: local PocketBase project path for later dev tools
- `PB_MCP_HTTP_TOKEN`: reserved for the optional HTTP transport

The core toolset is always enabled. Credentials are not returned by tools or
logged. Grant only the access required, and do not point a future `admin` mode
at production.

## MCP client configuration

Point an MCP client at the local build:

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

## Tests

```sh
npm run test:unit
npm run test:integration
npm test
```

The integration test downloads PocketBase v0.43.3 from the official release
site, verifies its published SHA-256 checksum, starts a temporary local server,
and connects to the MCP process with the official MCP client.
