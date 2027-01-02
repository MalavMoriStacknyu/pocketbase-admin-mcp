import { describe, expect, it } from "vitest";
import {
  isPublicOrUnauthenticatedRule,
  newlyPublicRules,
  publicRuleFields,
} from "../../src/util/rules.js";

describe("rule exposure helpers", () => {
  it.each([
    "",
    "   ",
    "id != ''",
    "id!=''",
    'id != ""',
    "1 = 1",
    "1=1",
    "true",
    "TRUE",
    "id != '' || @request.auth.id != ''",
    "(id != '' || @request.auth.id != '')",
    "(1 = 1)",
    "status = 'published'",
    "title = '@request.auth'",
    "@request.auth.id = ''",
    '@request.auth.id = ""',
    "@request.auth.id != '' || title != 'zz'",
    "(@request.auth.id != '' && status = 'mine') || status = 'public'",
  ])("flags %j as public or unauthenticated", (rule) => {
    expect(isPublicOrUnauthenticatedRule(rule)).toBe(true);
  });

  it.each([
    null,
    undefined,
    "@request.auth.id != ''",
    "@request.auth.id != '' && status = 'published'",
    "@request.auth.id != '' && (status = 'a' || status = 'b')",
    "@request.auth.role = 'admin'",
  ])("treats %j as authenticated or locked", (rule) => {
    expect(isPublicOrUnauthenticatedRule(rule)).toBe(false);
  });

  it("reports newly opened public or unauthenticated rules", () => {
    const before = { listRule: null, viewRule: null, createRule: "@request.auth.id != ''" };
    const after = { listRule: "id != ''", viewRule: "@request.auth.id != ''", createRule: "1 = 1" };
    expect(publicRuleFields(before)).toEqual([]);
    expect(publicRuleFields(after)).toEqual(["listRule", "createRule"]);
    expect(newlyPublicRules(before, after)).toEqual(["listRule", "createRule"]);
  });
});
