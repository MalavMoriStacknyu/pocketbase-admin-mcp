#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

try {
  const config = loadConfig();
  await serveStdio(() => createServer(config));
} catch (error) {
  console.error(
    "PocketBase MCP failed to start:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
