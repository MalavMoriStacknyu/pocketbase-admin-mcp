# PocketBase MCP

An MCP server for listing PocketBase collections and reading, creating, updating,
and deleting records. It uses PocketBase collection API rules, so grant the
configured account only the permissions it needs.

## Requirements

- Node.js 22.18+
- A reachable PocketBase instance

## Run

```sh
npm install
npm run build
POCKETBASE_URL=https://your-pocketbase.example npm start
```

Set `POCKETBASE_TOKEN` to authenticate with an existing PocketBase token, or set
both `POCKETBASE_EMAIL` and `POCKETBASE_PASSWORD` to authenticate with
`_superusers`. For a regular auth collection, set
`POCKETBASE_AUTH_COLLECTION` to its name as well. If no credentials are set,
requests are unauthenticated and PocketBase's API rules still apply.

## Tools

- `pb_list_collections`
- `pb_list_records` (up to 100 records per page; accepts PocketBase `filter` and `sort`)
- `pb_get_record`
- `pb_create_record`
- `pb_update_record`
- `pb_delete_record`

Configure your MCP client to launch `node /absolute/path/to/pocketbase-mcp/dist/index.js`
and provide the environment variables above.
