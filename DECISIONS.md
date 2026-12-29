# Implementation decisions

- Follow the supplied milestone order. M0 and M1 are complete; mutating and administrative toolsets are intentionally not registered yet.
- Use `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/client` 2.6.0, using the official v2 `serveStdio` entry point and Zod 4 object schemas.
- Use PocketBase JS SDK 0.29.0 and support PocketBase server 0.43.3+. The integration test downloads the server release from `ganigeorgiev.com`, verifies the official `checksums.txt` SHA-256 entry, then provisions a disposable superuser before starting `serve`.
- Keep `default` configured from environment variables and add named instances from `PB_MCP_CONFIG`; instance secrets are never included in health output.
- `pb_health` reports `version: null` when the health endpoint does not expose a version. The verified `/api/health` response has health status, message and data, but no guaranteed version field.
- Read-only schema and record inspection is registered only for enabled toolsets. Record writes remain withheld until M2 implements mode gating, confirmation, and audit requirements.

## Verified sources

- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) and its [v1-to-v2 migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2.html)
- PocketBase [health API](https://pocketbase.io/docs/api-health/) and [authentication docs](https://pocketbase.io/docs/authentication/)
- PocketBase [v0.43.3 release record](https://ganigeorgiev.com/pocketbase/releases?expr=tag%3D%22v0.43.3%22); the integration test downloads its archive and checksum from the official release asset API
