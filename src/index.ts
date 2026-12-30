#!/usr/bin/env node
import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  createMcpHandler,
} from "@modelcontextprotocol/server";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { loadConfig } from "./config.js";
import { createClients, createServer } from "./server.js";

try {
  const config = loadConfig();
  if (config.transport === "stdio") {
    await serveStdio(() => createServer(config));
  } else {
    if (!config.httpToken) {
      throw new Error("PB_MCP_HTTP_TOKEN is required for HTTP transport.");
    }
    const validateHost = localhostHostValidation();
    const validateOrigin = localhostOriginValidation();
    // Shared across requests so a password login is reused.
    const clients = createClients(config);
    const handler = createMcpHandler(() => createServer(config, clients), {
      legacy: "stateless",
      responseMode: "json",
    });
    const mcpNodeHandler = toNodeHandler(handler, { maxRequestBodySize: 4 * 1024 * 1024 });

    const httpServer = createHttpServer(async (req, res) => {
      if (!validateHost(req, res) || !validateOrigin(req, res)) return;
      if (req.url?.split("?")[0] !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const authorization = req.headers.authorization;
      const expected = `Bearer ${config.httpToken}`;
      const supplied = typeof authorization === "string" ? authorization : "";
      const suppliedBuffer = Buffer.from(supplied);
      const expectedBuffer = Buffer.from(expected);
      if (
        suppliedBuffer.length !== expectedBuffer.length ||
        !timingSafeEqual(suppliedBuffer, expectedBuffer)
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Unauthorized" },
          id: null,
        }));
        return;
      }
      await mcpNodeHandler(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.httpPort, config.httpHost, resolve);
    });
    console.error(
      `PocketBase MCP HTTP server listening on http://${config.httpHost}:${config.httpPort}/mcp`,
    );
  }
} catch (error) {
  console.error(
    "PocketBase MCP failed to start:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
