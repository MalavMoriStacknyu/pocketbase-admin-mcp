const ruleNames = ["listRule", "viewRule", "createRule", "updateRule", "deleteRule", "authRule", "manageRule"];

/** Rules set to "" are open to everyone; null means superusers only. */
export function publicRuleFields(collection: Record<string, unknown>): string[] {
  return ruleNames.filter((key) => collection[key] === "");
}

/** Rules that `after` opens to everyone and `before` did not. */
export function newlyPublicRules(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const open = publicRuleFields(before);
  return publicRuleFields(after).filter((key) => !open.includes(key));
}
