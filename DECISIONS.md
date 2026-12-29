# Implementation decisions

- Follow the supplied milestone order. M0-M2 are complete; schema and administrative mutation toolsets remain intentionally unregistered.
- Use `@modelcontextprotocol/server` 2.6.0 and `@modelcontextprotocol/client` 2.6.0, using the official v2 `serveStdio` entry point and Zod 4 object schemas.
- Use PocketBase JS SDK 0.29.0 and support PocketBase server 0.43.3+. The integration test downloads the server release from `ganigeorgiev.com`, verifies the official `checksums.txt` SHA-256 entry, then provisions a disposable superuser before starting `serve`.
- Keep `default` configured from environment variables and add named instances from `PB_MCP_CONFIG`; instance secrets are never included in health output.
- `pb_health` reports `version: null` when the health endpoint does not expose a version. The verified `/api/health` response has health status, message and data, but no guaranteed version field.
- Read-only schema and record inspection is registered only for enabled toolsets. Record write tools require non-readonly mode; destructive operations additionally require confirmation controls.
- Record write tools are registered only when the records toolset is enabled and at least one configured instance is writable. Each handler rechecks the selected instance's mode; writes to `_` collections require admin mode.
- Delete confirmations are HMAC-signed, expire after five minutes, bind the exact instance, arguments, and cascade preview, and use an exclusive on-disk nonce claim for one-time consumption across process restarts. The secret comes from `PB_MCP_CONFIRMATION_SECRET`; persistent state and JSONL audit entries use `PB_MCP_STATE_DIR`.
- Delete previews enumerate PocketBase relation fields with `cascadeDelete`, count attached file references, and recompute impact immediately before execution. They fail closed above 10,000 affected records. The cascade direction and API behavior are exercised against PocketBase v0.43.3.
- The batch tool reads live batch settings and refuses when disabled or over `batch.maxRequests`. It does not split a requested atomic batch into multiple transactions; delete batches are delete-only to keep their previews accurate.
- PocketBase v0.43.3 returns relation metadata such as `collectionId` directly on each field, so `pb_overview` reads that property rather than a legacy nested `options` object.

## Verified sources

- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) and its [v1-to-v2 migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2.html)
- PocketBase [health API](https://pocketbase.io/docs/api-health/) and [authentication docs](https://pocketbase.io/docs/authentication/)
- PocketBase [v0.43.3 release record](https://ganigeorgiev.com/pocketbase/releases?expr=tag%3D%22v0.43.3%22); the integration test downloads its archive and checksum from the official release asset API
