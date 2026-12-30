import type { AppConfig } from "../config.js";

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+.]/g, "\\$&");
}

export function matchesToolPattern(pattern: string, toolName: string): boolean {
  const expression = [...pattern].map((character) => {
    if (character === "*") return ".*";
    if (character === "?") return ".";
    return escapeRegex(character);
  }).join("");
  return new RegExp(`^${expression}$`).test(toolName);
}

function matchesAny(patterns: string[] | undefined, toolName: string): boolean {
  return patterns?.some((pattern) => matchesToolPattern(pattern, toolName)) ?? false;
}

export function isToolAllowed(
  config: AppConfig,
  instanceName: string,
  toolName: string,
): boolean {
  const instance = config.instances[instanceName];

  if (matchesAny(config.denyTools, toolName) ||
      matchesAny(instance?.denyTools, toolName)) {
    return false;
  }

  if (config.allowTools && !matchesAny(config.allowTools, toolName)) {
    return false;
  }
  if (instance?.allowTools && !matchesAny(instance.allowTools, toolName)) {
    return false;
  }
  return true;
}

export function isToolAllowedForAnyInstance(
  config: AppConfig,
  toolName: string,
): boolean {
  if (matchesAny(config.denyTools, toolName)) return false;
  if (config.allowTools && !matchesAny(config.allowTools, toolName)) return false;
  return Object.keys(config.instances).some((instanceName) =>
    isToolAllowed(config, instanceName, toolName));
}

/** Every instance a call touches; pb_schema_diff names two. */
export function targetedInstances(toolName: string, args: unknown): string[] {
  const input = (args ?? {}) as Record<string, unknown>;
  const name = (value: unknown) => typeof value === "string" ? value : "default";
  if (toolName !== "pb_schema_diff") return [name(input.instance)];
  return [
    name(input.targetInstance),
    ...(input.source === undefined ? [name(input.sourceInstance)] : []),
  ];
}
