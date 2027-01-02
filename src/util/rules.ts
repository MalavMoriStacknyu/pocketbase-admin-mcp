const ruleNames = ["listRule", "viewRule", "createRule", "updateRule", "deleteRule", "authRule", "manageRule"];
const TAUTOLOGY_CLAUSES = new Set(["id!=''", 'id!=""', "1=1", "true"]);

function stripQuotedLiterals(rule: string): string {
  return rule.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, " ");
}

/**
 * Returns true if a PocketBase rule allows public or unauthenticated access:
 * - empty / whitespace-only string (`""`)
 * - tautological expressions (`id != ''`, `id != ""`, `1 = 1`, `true`, including `||` branches)
 * - any non-null rule without an `@request.auth` reference outside string literals
 *   (including `authRule` without `@request.auth`, which permits unauthenticated login attempts)
 */
export function isPublicOrUnauthenticatedRule(rule: unknown): boolean {
  if (typeof rule !== "string") return false;
  const trimmed = rule.trim();
  if (trimmed === "") return true;

  const compact = trimmed.replace(/\s+/g, "").toLowerCase();
  const unwrapped = compact.replace(/^\(+|\)+$/g, "");
  if (TAUTOLOGY_CLAUSES.has(unwrapped)) return true;
  if (compact.split("||").some((branch) => TAUTOLOGY_CLAUSES.has(branch.replace(/^\(+|\)+$/g, "")))) {
    return true;
  }

  return !/@request\.auth\b/.test(stripQuotedLiterals(trimmed));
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
