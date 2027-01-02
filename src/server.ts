import { McpServer } from "@modelcontextprotocol/server";
import { createRequire } from "node:module";
import * as z from "zod/v4";
import type { AppConfig } from "./config.js";
import { PocketBaseClient } from "./pb/client.js";
import { pocketBaseErrorMessage } from "./pb/errors.js";
import { appendAudit } from "./safety/audit.js";
import { registerRecordWriteTools } from "./tools/record-writes.js";
import { registerSchemaWriteTools } from "./tools/schema-writes.js";
import { registerAuthRulesFileTools } from "./tools/auth-rules-files.js";
import { registerAdminTools } from "./tools/admin-m5.js";
import { registerCustomSendTools } from "./tools/custom-send.js";
import { registerDevTools } from "./tools/dev-m6.js";
import { registerM6Extras } from "./m6.js";
import { isToolAllowed, isToolAllowedForAnyInstance, targetedInstances } from "./safety/tool-policy.js";
import { assertNoSensitiveFieldReferences, stripHiddenRecordFields } from "./safety/field-exposure.js";
import { toolOutputSchema, toolResult } from "./util/output.js";
import { instanceClient, readAnnotations, toolError } from "./tools/shared.js";

const healthOutputSchema = z.object({
  instance: z.string(),
  url: z.string(),
  mode: z.enum(["readonly", "write", "admin"]),
  toolsets: z.array(z.string()),
  pocketbase: z.record(z.string(), z.unknown()),
  version: z.string().nullable(),
});

const instanceInput = z.string().min(1).max(63)
  .optional()
  .describe("Configured instance name; defaults to default.");
const fieldsInput = z.string().max(4096).optional()
  .describe("Comma-separated PocketBase fields to return.");
const filterInput = {
  filter: z.string().min(1).max(20_000).optional()
    .describe("PocketBase filter expression; use {:name} placeholders for values."),
  filterParams: z.record(z.string(), z.unknown()).optional()
    .describe("Values for filter placeholders, for example {\"name\":\"draft\"}."),
};

function compileFilter(
  client: PocketBaseClient,
  filter?: string,
  filterParams?: Record<string, unknown>,
): string | undefined {
  if (filterParams !== undefined && filter === undefined) {
    throw new Error("filterParams require a filter expression.");
  }
  return filter === undefined ? undefined : client.pb.filter(filter, filterParams);
}

async function readTool(
  clients: Map<string, PocketBaseClient>,
  instance: string | undefined,
  summary: string,
  operation: (client: PocketBaseClient) => Promise<unknown>,
  before?: (client: PocketBaseClient) => Promise<void>,
) {
  try {
    const { name, client } = instanceClient(clients, instance);
    if (before) await before(client);
    const data = await client.read(() => operation(client));
    return toolResult(`${summary} (instance "${name}")`, data);
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}

// Read from package.json so the reported version cannot drift from the published one.
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

export function createClients(config: AppConfig): Map<string, PocketBaseClient> {
  return new Map(
    Object.entries(config.instances).map(([name, instance]) => [
      name,
      new PocketBaseClient(instance),
    ]),
  );
}

export function createServer(config: AppConfig, clients = createClients(config)): McpServer {
  const server = new McpServer(
    { name: "pocketbase-mcp", version },
    { maxToolInputElements: 10_000 },
  );

  const sdkRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, options: object, callback: unknown) => {
    if (!isToolAllowedForAnyInstance(config, name)) {
      const registered = Reflect.apply(sdkRegisterTool, server, [name, options, callback]) as {
        disable(): void;
      };
      registered.disable();
      return registered;
    }

    const guardedCallback = async (args: unknown, context: unknown) => {
      const instanceName = targetedInstances(name, args)
        .find((instance) => !isToolAllowed(config, instance, name));
      if (instanceName !== undefined) {
        try {
          await appendAudit(config.stateDir, {
            instance: instanceName,
            tool: name,
            arguments: args,
            outcome: "denied",
          });
        } catch {
          // Do not weaken policy denial if audit logging fails.
        }
        return {
          content: [{
            type: "text" as const,
            text: `Tool "${name}" is blocked for instance "${instanceName}" by MCP tool policy.`,
          }],
          isError: true,
        };
      }
      if (typeof callback !== "function") {
        throw new Error(`Invalid MCP callback for tool "${name}".`);
      }
      return Reflect.apply(callback, undefined, [args, context]);
    };
    return Reflect.apply(sdkRegisterTool, server, [name, options, guardedCallback]);
  }) as typeof server.registerTool;

  if (config.toolsets.includes("core")) {
    server.registerTool(
      "pb_health",
      {
        title: "Check PocketBase health",
        description: 'Check PocketBase reachability and MCP configuration. Use this first. Example: {"instance":"default"}.',
        inputSchema: z.object({ instance: instanceInput }),
        outputSchema: healthOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance }) => {
        const instanceName = instance ?? "default";
        const client = clients.get(instanceName);
        if (!client) {
          return toolError(
            `Unknown PocketBase instance "${instanceName}". Configured instances: ${
              [...clients.keys()].join(", ")
            }.`,
          );
        }

        try {
          const health = await client.health();
          const version = typeof health.data.version === "string" ? health.data.version : null;
          const result = {
            instance: instanceName,
            url: client.config.url,
            mode: client.config.mode,
            toolsets: config.toolsets,
            pocketbase: health,
            version,
          };
          return {
            content: [{
              type: "text" as const,
              text: `PocketBase is healthy at ${client.config.url} (instance "${instanceName}", mode "${client.config.mode}").`,
            }],
            structuredContent: result,
          };
        } catch (error) {
          return toolError(
            error instanceof Error
              ? error.message
              : pocketBaseErrorMessage(error, client.config.url, "none"),
          );
        }
      },
    );

    server.registerTool(
      "pb_instances_list",
      {
        description: 'List configured PocketBase instances without credentials. Example: call with {}.',
        inputSchema: z.object({}),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async () => toolResult(
        "Configured PocketBase instances",
        Object.entries(config.instances).map(([name, instance]) => ({
          name,
          url: instance.url,
          mode: instance.mode,
        })),
      ),
    );

    server.registerTool(
      "pb_overview",
      {
        description: 'Summarize collection types, record counts, and relations. Use this first to understand a backend. Example: {"instance":"default"}.',
        inputSchema: z.object({ instance: instanceInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance }) => readTool(
        clients,
        instance,
        "PocketBase collections overview",
        async (client) => {
          const collections = await client.pb.collections.getFullList({ sort: "name" });
          const namesById = new Map(collections.map((collection) => [collection.id, collection.name]));
          const overview = [];
          for (const collection of collections) {
            const records = await client.pb.collection(collection.name).getList(1, 1, {
              fields: "id",
              skipTotal: false,
            });
            overview.push({
              id: collection.id,
              name: collection.name,
              type: collection.type,
              recordCount: records.totalItems,
              relations: collection.fields
                .filter((field) => field.type === "relation")
                .map((field) => ({
                  field: field.name,
                  collection: namesById.get(field.collectionId) ?? field.collectionId,
                })),
            });
          }
          return overview;
        },
      ),
    );
  }

  if (config.toolsets.includes("schema")) {
    server.registerTool(
      "pb_collections_list",
      {
        description: 'List PocketBase collection definitions, including fields, rules, and indexes. Example: {"sort":"name","fields":"id,name,type,fields"}.',
        inputSchema: z.object({
          instance: instanceInput,
          ...filterInput,
          sort: z.string().max(2048).optional(),
          fields: fieldsInput,
        }).refine(
          ({ filter, filterParams }) => filterParams === undefined || filter !== undefined,
          { message: "filterParams require a filter expression.", path: ["filterParams"] },
        ),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, filter, filterParams, sort, fields }) =>
        readTool(clients, instance, "PocketBase collection definitions", async (client) => {
          const compiledFilter = compileFilter(client, filter, filterParams);
          return client.pb.collections.getFullList({
            ...(compiledFilter === undefined ? {} : { filter: compiledFilter }),
            ...(sort === undefined ? {} : { sort }),
            ...(fields === undefined ? {} : { fields }),
          });
        }),
    );

    server.registerTool(
      "pb_collection_get",
      {
        description: 'Get one PocketBase collection definition by name or ID, including fields, rules, and indexes. Example: {"collection":"posts"}.',
        inputSchema: z.object({
          instance: instanceInput,
          collection: z.string().min(1).max(255),
          fields: fieldsInput,
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, fields }) =>
        readTool(clients, instance, `PocketBase collection ${JSON.stringify(collection)}`, (client) =>
          client.pb.collections.getOne(collection, fields === undefined ? {} : { fields })),
    );

    server.registerTool(
      "pb_collection_scaffolds",
      {
        description: 'Get PocketBase default collection shapes for base, auth, and view collections. Example: call with {}.',
        inputSchema: z.object({ instance: instanceInput, fields: fieldsInput }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, fields }) =>
        readTool(clients, instance, "PocketBase collection scaffolds", (client) =>
          client.pb.collections.getScaffolds(fields === undefined ? {} : { fields })),
    );
  }

  if (config.toolsets.includes("records")) {
    server.registerTool(
      "pb_records_list",
      {
        description: 'List PocketBase records with filters, sorting, relation expansion, and field selection. Example: {"collection":"posts","filter":"status = {:status}","filterParams":{"status":"published"},"perPage":30}.',
        inputSchema: z.object({
          instance: instanceInput,
          collection: z.string().min(1).max(255),
          ...filterInput,
          sort: z.string().max(2048).optional(),
          expand: z.string().max(4096).optional(),
          fields: fieldsInput,
          page: z.number().int().min(1).default(1),
          perPage: z.number().int().min(1).max(200).default(30),
          skipTotal: z.boolean().default(false),
        }).refine(
          ({ filter, filterParams }) => filterParams === undefined || filter !== undefined,
          { message: "filterParams require a filter expression.", path: ["filterParams"] },
        ),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, filter, filterParams, sort, expand, fields, page, perPage, skipTotal }) =>
        readTool(
          clients,
          instance,
          `Records from ${JSON.stringify(collection)} (page ${page})`,
          async (client) => {
            const compiledFilter = compileFilter(client, filter, filterParams);
            const result = await client.pb.collection(collection).getList(page, perPage, {
              ...(compiledFilter === undefined ? {} : { filter: compiledFilter }),
              ...(sort === undefined ? {} : { sort }),
              ...(expand === undefined ? {} : { expand }),
              ...(fields === undefined ? {} : { fields }),
              skipTotal,
            });
            return stripHiddenRecordFields(client, collection, result);
          },
          (client) =>
            assertNoSensitiveFieldReferences(client, collection, {
              filter: compileFilter(client, filter, filterParams),
              sort,
            }),
        ),
    );

    server.registerTool(
      "pb_record_get",
      {
        description: 'Get a PocketBase record by ID. Example: {"collection":"posts","id":"RECORD_ID","fields":"id,title"}.',
        inputSchema: z.object({
          instance: instanceInput,
          collection: z.string().min(1).max(255),
          id: z.string().min(1).max(255),
          fields: fieldsInput,
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, id, fields }) =>
        readTool(clients, instance, `Record ${JSON.stringify(id)} from ${JSON.stringify(collection)}`, async (client) => {
          const record = await client.pb.collection(collection).getOne(id, fields === undefined ? {} : { fields });
          return stripHiddenRecordFields(client, collection, record);
        }),
    );

    server.registerTool(
      "pb_record_first",
      {
        description: 'Get the first PocketBase record matching a filter expression. Example: {"collection":"posts","filter":"slug = {:slug}","filterParams":{"slug":"hello"}}.',
        inputSchema: z.object({
          instance: instanceInput,
          collection: z.string().min(1).max(255),
          filter: z.string().min(1).max(20_000),
          filterParams: z.record(z.string(), z.unknown()).optional(),
          expand: z.string().max(4096).optional(),
          fields: fieldsInput,
        }),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, filter, filterParams, expand, fields }) =>
        readTool(
          clients,
          instance,
          `First matching record from ${JSON.stringify(collection)}`,
          async (client) => {
            const record = await client.pb.collection(collection).getFirstListItem(
              client.pb.filter(filter, filterParams),
              {
                ...(expand === undefined ? {} : { expand }),
                ...(fields === undefined ? {} : { fields }),
              },
            );
            return stripHiddenRecordFields(client, collection, record);
          },
          (client) =>
            assertNoSensitiveFieldReferences(client, collection, {
              filter: compileFilter(client, filter, filterParams),
            }),
        ),
    );

    server.registerTool(
      "pb_records_count",
      {
        description: 'Count PocketBase records matching a filter without returning rows. Example: {"collection":"posts","filter":"status = {:status}","filterParams":{"status":"published"}}.',
        inputSchema: z.object({
          instance: instanceInput,
          collection: z.string().min(1).max(255),
          ...filterInput,
        }).refine(
          ({ filter, filterParams }) => filterParams === undefined || filter !== undefined,
          { message: "filterParams require a filter expression.", path: ["filterParams"] },
        ),
        outputSchema: toolOutputSchema,
        annotations: readAnnotations,
      },
      async ({ instance, collection, filter, filterParams }) =>
        readTool(
          clients,
          instance,
          `Record count for ${JSON.stringify(collection)}`,
          async (client) => {
            const compiledFilter = compileFilter(client, filter, filterParams);
            const result = await client.pb.collection(collection).getList(1, 1, {
              ...(compiledFilter === undefined ? {} : { filter: compiledFilter }),
              fields: "id",
              skipTotal: false,
            });
            return { collection, count: result.totalItems };
          },
          (client) =>
            assertNoSensitiveFieldReferences(client, collection, {
              filter: compileFilter(client, filter, filterParams),
            }),
        ),
    );
  }

  registerRecordWriteTools(server, config, clients);
  registerSchemaWriteTools(server, config, clients);
  registerAuthRulesFileTools(server, config, clients);
  registerAdminTools(server, config, clients);
  registerDevTools(server, config, clients);
  registerCustomSendTools(server, config, clients);
  registerM6Extras(server, config, clients);
  return server;
}
