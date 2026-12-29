#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import PocketBase from "pocketbase";
import { z } from "zod";

const server = new McpServer({
  name: "pocketbase-mcp",
  version: "0.1.0",
});

const collectionName = z.string().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/);
const recordId = z.string().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/);
const recordData = z.record(z.string(), z.unknown());

async function respond(operation: () => Promise<unknown>) {
  try {
    const result = await operation();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: error instanceof Error ? error.message : String(error),
      }],
    };
  }
}

const url = process.env.POCKETBASE_URL;
if (!url) {
  throw new Error("POCKETBASE_URL is required");
}

const token = process.env.POCKETBASE_TOKEN;
const email = process.env.POCKETBASE_EMAIL;
const password = process.env.POCKETBASE_PASSWORD;
if (token && (email || password)) {
  throw new Error("Set either POCKETBASE_TOKEN or email/password, not both");
}
if ((email && !password) || (!email && password)) {
  throw new Error("Set both POCKETBASE_EMAIL and POCKETBASE_PASSWORD");
}

const pb = new PocketBase(url);
if (token) {
  pb.authStore.save(token);
}

server.registerTool(
  "pb_list_collections",
  { description: "List PocketBase collections.", inputSchema: {} },
  async () => respond(() => pb.collections.getFullList({ sort: "name" })),
);

server.registerTool(
  "pb_list_records",
  {
    description: "List records from a collection with optional PocketBase filter and sort.",
    inputSchema: {
      collection: collectionName,
      page: z.number().int().min(1).default(1),
      perPage: z.number().int().min(1).max(100).default(20),
      filter: z.string().optional(),
      sort: z.string().optional(),
    },
  },
  async ({ collection, page, perPage, filter, sort }) =>
    respond(() => pb.collection(collection).getList(page, perPage, {
      ...(filter === undefined ? {} : { filter }),
      ...(sort === undefined ? {} : { sort }),
    })),
);

server.registerTool(
  "pb_get_record",
  { description: "Get a record by ID.", inputSchema: { collection: collectionName, id: recordId } },
  async ({ collection, id }) => respond(() => pb.collection(collection).getOne(id)),
);

server.registerTool(
  "pb_create_record",
  { description: "Create a record in a collection.", inputSchema: { collection: collectionName, data: recordData } },
  async ({ collection, data }) => respond(() => pb.collection(collection).create(data)),
);

server.registerTool(
  "pb_update_record",
  { description: "Update a record by ID.", inputSchema: { collection: collectionName, id: recordId, data: recordData } },
  async ({ collection, id, data }) =>
    respond(() => pb.collection(collection).update(id, data)),
);

server.registerTool(
  "pb_delete_record",
  { description: "Delete a record by ID.", inputSchema: { collection: collectionName, id: recordId } },
  async ({ collection, id }) => respond(async () => {
    await pb.collection(collection).delete(id);
    return { success: true };
  }),
);

if (email && password) {
  await pb.collection(process.env.POCKETBASE_AUTH_COLLECTION ?? "_superusers")
    .authWithPassword(email, password);
}

await server.connect(new StdioServerTransport());
