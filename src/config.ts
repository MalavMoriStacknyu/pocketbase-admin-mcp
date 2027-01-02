import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as z from "zod/v4";
import { assertSafeDataDir, normalizePathKey } from "./util/paths.js";

export const modes = ["readonly", "write", "admin"] as const;
export const toolsets = [
  "core",
  "schema",
  "records",
  "auth",
  "rules",
  "files",
  "admin",
  "sql",
  "dev",
] as const;
export const transports = ["stdio", "http"] as const;

export type Mode = (typeof modes)[number];
export type Toolset = (typeof toolsets)[number];
export type Transport = (typeof transports)[number];

export interface PocketBaseInstance {
  url: string;
  mode: Mode;
  token?: string;
  email?: string;
  password?: string;
  dataDir?: string;
  allowTools?: string[];
  denyTools?: string[];
  disposable?: boolean;
}

export interface AppConfig {
  instances: Record<string, PocketBaseInstance>;
  toolsets: Toolset[];
  allowTools?: string[];
  denyTools?: string[];
  dataDir?: string;
  stateDir: string;
  confirmationSecret?: string;
  httpToken?: string;
  httpHost: string;
  httpPort: number;
  transport: Transport;
}

const modeSchema = z.enum(modes);
const toolsetSchema = z.enum(toolsets);
function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" ||
    normalized === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(normalized);
}
const urlSchema = z.string().url().refine((value) => {
  const parsed = new URL(value);
  const protocolAllowed = parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  return protocolAllowed &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash;
}, "Use HTTPS for remote URLs and HTTP only for localhost; do not include embedded credentials, query, or fragment");

const authFields = {
  token: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
};

const toolPatternSchema = z.array(
  z.string().trim().min(1).max(255).regex(
    /^[A-Za-z0-9_*?-]+$/,
    "Tool patterns may contain letters, numbers, _, *, ?, and -",
  ),
).optional();

const instanceFileSchema = z.object({
  url: urlSchema,
  ...authFields,
  mode: modeSchema.optional(),
  dataDir: z.string().min(1).optional(),
  allowTools: toolPatternSchema,
  denyTools: toolPatternSchema,
  disposable: z.boolean().optional(),
}).strict().superRefine((instance, context) => {
  if ((instance.email && !instance.password) || (!instance.email && instance.password)) {
    context.addIssue({
      code: "custom",
      message: "Set both email and password",
      path: ["email"],
    });
  }
  if (instance.token && (instance.email || instance.password)) {
    context.addIssue({
      code: "custom",
      message: "Set either token or email/password, not both",
      path: ["token"],
    });
  }
});

const instancesSchema = z.record(z.string(), instanceFileSchema).superRefine((instances, context) => {
  for (const name of Object.keys(instances)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) {
      context.addIssue({
        code: "custom",
        message: "Instance names must use letters, numbers, underscores, or hyphens",
        path: [name],
      });
    } else if (name === "default") {
      context.addIssue({
        code: "custom",
        message: "The default instance is configured through environment variables",
        path: [name],
      });
    }
  }
  if (Object.keys(instances).length === 0) {
    context.addIssue({
      code: "custom",
      message: "At least one named instance is required",
    });
  }
});

const configFileSchema = z.object({ instances: instancesSchema }).strict();

const environmentSchema = z.object({
  PB_URL: urlSchema.default("http://127.0.0.1:8090"),
  PB_TOKEN: z.string().min(1).optional(),
  PB_EMAIL: z.string().min(1).optional(),
  PB_PASSWORD: z.string().min(1).optional(),
  PB_MCP_MODE: modeSchema.default("readonly"),
  PB_MCP_TOOLSETS: z.string().default("core,schema,records"),
  PB_MCP_ALLOW_TOOLS: z.string().optional(),
  PB_MCP_DENY_TOOLS: z.string().optional(),
  PB_MCP_DISPOSABLE: z.enum(["true", "false"]).default("false"),
  PB_MCP_ALLOW_REMOTE_WRITES: z.enum(["true", "false"]).default("false"),
  PB_MCP_CONFIG: z.string().optional(),
  PB_MCP_DATA_DIR: z.string().min(1).optional(),
  PB_MCP_STATE_DIR: z.string().min(1).optional(),
  PB_MCP_CONFIRMATION_SECRET: z.string().min(32).optional(),
  PB_MCP_HTTP_TOKEN: z.string().min(32).optional(),
  PB_MCP_HTTP_HOST: z.string().min(1).default("127.0.0.1"),
  PB_MCP_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  PB_MCP_TRANSPORT: z.enum(transports).default("stdio"),
}).superRefine((env, context) => {
  if (env.PB_MCP_TRANSPORT === "http" && !env.PB_MCP_HTTP_TOKEN) {
    context.addIssue({
      code: "custom",
      message: "PB_MCP_HTTP_TOKEN is required for HTTP transport",
      path: ["PB_MCP_HTTP_TOKEN"],
    });
  }
  if (!isLoopbackHostname(env.PB_MCP_HTTP_HOST)) {
    context.addIssue({
      code: "custom",
      message: "PB_MCP_HTTP_HOST must be localhost, 127.0.0.1, or ::1",
      path: ["PB_MCP_HTTP_HOST"],
    });
  }
  if ((env.PB_EMAIL && !env.PB_PASSWORD) || (!env.PB_EMAIL && env.PB_PASSWORD)) {
    context.addIssue({
      code: "custom",
      message: "Set both PB_EMAIL and PB_PASSWORD",
      path: ["PB_EMAIL"],
    });
  }
  if (env.PB_TOKEN && (env.PB_EMAIL || env.PB_PASSWORD)) {
    context.addIssue({
      code: "custom",
      message: "Set either PB_TOKEN or PB_EMAIL/PB_PASSWORD, not both",
      path: ["PB_TOKEN"],
    });
  }
});

function validationMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "configuration"}: ${issue.message}`)
    .join("; ");
}

function parseToolsets(raw: string): Toolset[] {
  const requested = raw.trim() === "all" ? [...toolsets] : raw.split(",").map((item) => item.trim());
  const parsed = z.array(toolsetSchema).parse(requested);
  return [...new Set<Toolset>(["core", ...parsed])];
}

function parseToolPatterns(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const patterns = raw.split(",").map((item) => item.trim()).filter(Boolean);
  if (patterns.length === 0) return undefined;
  const parsed = z.array(
    z.string().min(1).max(255).regex(
      /^[A-Za-z0-9_*?-]+$/,
      "Tool patterns may contain letters, numbers, _, *, ?, and -",
    ),
  ).safeParse(patterns);
  if (!parsed.success) {
    throw new Error(`Invalid tool pattern: ${validationMessage(parsed.error)}`);
  }
  return [...new Set(parsed.data)];
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  workingDirectory = process.cwd(),
): AppConfig {
  const parsedEnv = environmentSchema.safeParse(env);
  if (!parsedEnv.success) {
    throw new Error(`Invalid PocketBase MCP environment: ${validationMessage(parsedEnv.error)}`);
  }

  const values = parsedEnv.data;
  let fileInstances: Record<string, z.output<typeof instanceFileSchema>> = {};
  let configBaseDir = workingDirectory;
  if (values.PB_MCP_CONFIG) {
    const configPath = resolve(workingDirectory, values.PB_MCP_CONFIG);
    configBaseDir = dirname(configPath);
    try {
      fileInstances = configFileSchema.parse(
        JSON.parse(readFileSync(configPath, "utf8")),
      ).instances;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new Error(`Invalid config file ${configPath}: ${validationMessage(error)}`);
      }
      throw new Error(
        `Unable to read PocketBase MCP config file ${configPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const instances: AppConfig["instances"] = {
    default: {
      url: values.PB_URL,
      mode: values.PB_MCP_MODE,
      ...(values.PB_TOKEN ? { token: values.PB_TOKEN } : {}),
      ...(values.PB_EMAIL ? { email: values.PB_EMAIL } : {}),
      ...(values.PB_PASSWORD ? { password: values.PB_PASSWORD } : {}),
      ...(parseToolPatterns(values.PB_MCP_ALLOW_TOOLS)
        ? { allowTools: parseToolPatterns(values.PB_MCP_ALLOW_TOOLS) }
        : {}),
      ...(parseToolPatterns(values.PB_MCP_DENY_TOOLS)
        ? { denyTools: parseToolPatterns(values.PB_MCP_DENY_TOOLS) }
        : {}),
      ...(values.PB_MCP_DISPOSABLE === "true" ? { disposable: true } : {}),
    },
  };
  const dataDir = values.PB_MCP_DATA_DIR
    ? resolve(workingDirectory, values.PB_MCP_DATA_DIR)
    : undefined;
  if (dataDir) {
    assertSafeDataDir(dataDir);
  }

  for (const [name, instance] of Object.entries(fileInstances)) {
    const instanceDataDir = instance.dataDir
      ? resolve(configBaseDir, instance.dataDir)
      : undefined;
    if (instanceDataDir) {
      assertSafeDataDir(instanceDataDir);
    }
    instances[name] = {
      ...instance,
      ...(instanceDataDir ? { dataDir: instanceDataDir } : {}),
      mode: instance.mode ?? values.PB_MCP_MODE,
    };
  }

  const explicitDirs = new Set<string>();
  if (dataDir) explicitDirs.add(normalizePathKey(dataDir));
  for (const [name, instance] of Object.entries(instances)) {
    if (!instance.dataDir) continue;
    const key = normalizePathKey(instance.dataDir);
    if (explicitDirs.has(key)) {
      throw new Error(
        `Instance "${name}" dataDir (${instance.dataDir}) must not duplicate another instance's dataDir or PB_MCP_DATA_DIR.`,
      );
    }
    explicitDirs.add(key);
  }

  // A model can confirm its own deletes, so writing to a remote server is an explicit choice.
  if (values.PB_MCP_ALLOW_REMOTE_WRITES !== "true") {
    for (const [name, instance] of Object.entries(instances)) {
      if (instance.mode !== "readonly" && !isLoopbackHostname(new URL(instance.url).hostname)) {
        throw new Error(
          `Instance "${name}" is remote and in ${instance.mode} mode. Use readonly, or set PB_MCP_ALLOW_REMOTE_WRITES=true.`,
        );
      }
    }
  }

  let enabledToolsets: Toolset[];
  try {
    enabledToolsets = parseToolsets(values.PB_MCP_TOOLSETS);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(`Invalid PB_MCP_TOOLSETS: ${validationMessage(error)}`);
    }
    throw error;
  }

  return {
    instances,
    toolsets: enabledToolsets,
    ...(parseToolPatterns(values.PB_MCP_ALLOW_TOOLS)
      ? { allowTools: parseToolPatterns(values.PB_MCP_ALLOW_TOOLS) }
      : {}),
    ...(parseToolPatterns(values.PB_MCP_DENY_TOOLS)
      ? { denyTools: parseToolPatterns(values.PB_MCP_DENY_TOOLS) }
      : {}),
    ...(dataDir ? { dataDir } : {}),
    stateDir: resolve(
      workingDirectory,
      values.PB_MCP_STATE_DIR ?? join(homedir(), ".local", "state", "pocketbase-mcp"),
    ),
    ...(values.PB_MCP_CONFIRMATION_SECRET
      ? { confirmationSecret: values.PB_MCP_CONFIRMATION_SECRET }
      : {}),
    ...(values.PB_MCP_HTTP_TOKEN ? { httpToken: values.PB_MCP_HTTP_TOKEN } : {}),
    httpHost: values.PB_MCP_HTTP_HOST,
    httpPort: values.PB_MCP_HTTP_PORT,
    transport: values.PB_MCP_TRANSPORT,
  };
}
