const ruleNames = ["listRule", "viewRule", "createRule", "updateRule", "deleteRule", "authRule", "manageRule"];
const TAUTOLOGY_CLAUSES = new Set(["id!=''", 'id!=""', "1=1", "true"]);
const EMPTY_AUTH_ID_REGEX =
  /(?:@request\.auth\.id\s*(?:=|\?=|~)\s*(?:''|"")|(?:''|"")\s*(?:=|\?=|~)\s*@request\.auth\.id)/i;

function stripQuotedLiterals(rule: string): string {
  return rule.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, " ");
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let quote: "'" | '"' | null = null;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i]!;
      if (quote) {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i < current.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function splitTopLevelOr(expr: string): string[] {
  const branches: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (depth === 0 && ch === "|" && expr[i + 1] === "|") {
      branches.push(expr.slice(start, i));
      i += 1;
      start = i + 1;
    }
  }
  branches.push(expr.slice(start));
  return branches;
}

/**
 * Returns true if a PocketBase rule allows public or unauthenticated access:
 * - empty / whitespace-only string (`""`)
 * - tautological expressions (`id != ''`, `id != ""`, `1 = 1`, `true`, including `||` branches)
 * - guest-only `@request.auth.id = ''` checks
 * - any top-level `||` branch without an `@request.auth` reference outside string literals
 */
export function isPublicOrUnauthenticatedRule(rule: unknown): boolean {
  if (typeof rule !== "string") return false;
  const trimmed = rule.trim();
  if (trimmed === "") return true;

  const unwrappedExpr = unwrapOuterParens(trimmed);
  for (const rawBranch of splitTopLevelOr(unwrappedExpr)) {
    const branch = unwrapOuterParens(rawBranch);
    const compact = branch.replace(/\s+/g, "").toLowerCase();
    if (TAUTOLOGY_CLAUSES.has(compact)) return true;
    if (EMPTY_AUTH_ID_REGEX.test(branch)) return true;
    if (!/@request\.auth\b/.test(stripQuotedLiterals(branch))) return true;
  }

  return false;
}

export function pickRules(collection: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ruleNames) {
    if (key in collection && collection[key] !== undefined) {
      result[key] = collection[key];
    }
  }
  return result;
}

/** Rules that differ between `before` and `after`. */
export function changedRuleFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return ruleNames.filter((key) => {
    const prev = key in before ? before[key] : undefined;
    const next = key in after ? after[key] : undefined;
    return prev !== next;
  });
}

/** Rules that allow public or unauthenticated access; null means superusers only. */
export function publicRuleFields(collection: Record<string, unknown>): string[] {
  return ruleNames.filter((key) => isPublicOrUnauthenticatedRule(collection[key]));
}

/** Rules that `after` opens to public/unauthenticated access and `before` did not. */
export function newlyPublicRules(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const open = publicRuleFields(before);
  return publicRuleFields(after).filter((key) => !open.includes(key));
}
