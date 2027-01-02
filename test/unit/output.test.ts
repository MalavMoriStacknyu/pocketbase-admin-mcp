import { describe, expect, it } from "vitest";
import { redactSecrets, toolResult } from "../../src/util/output.js";

describe("PocketBase tool output", () => {
  it("redacts nested credentials without changing ordinary fields", () => {
    expect(redactSecrets({
      title: "A post",
      oauth2: { clientSecret: "hidden" },
      smtp: { password: "hidden" },
      tokenKey: "hidden",
    })).toEqual({
      title: "A post",
      oauth2: { clientSecret: "[REDACTED]" },
      smtp: "[REDACTED]",
      tokenKey: "[REDACTED]",
    });
  });

  it("preserves the one-time confirmation token returned to the caller", () => {
    expect(toolResult("Preview", { confirm_token: "one-time-token" }).structuredContent.data)
      .toEqual({ confirm_token: "one-time-token" });
    expect(redactSecrets({ access_token: "hidden" })).toEqual({ access_token: "[REDACTED]" });
    expect(redactSecrets({ otpId: "hidden-otp-id" })).toEqual({ otpId: "[REDACTED]" });
  });

  it("trims oversized list results and reports how to continue", () => {
    const result = toolResult("Loaded page", {
      page: 2,
      items: Array.from({ length: 10 }, (_, index) => ({ id: String(index), body: "x".repeat(10_000) })),
    });

    expect(result.structuredContent.truncated).toBe(true);
    expect(result.structuredContent.truncationNotice).toContain("request page 3");
    expect(JSON.stringify(result.structuredContent).length + result.content[0].text.length)
      .toBeLessThanOrEqual(50_000);
  });

  it("omits a single oversized item rather than emitting malformed partial data", () => {
    const result = toolResult("Loaded record", { body: "x".repeat(60_000) });

    expect(result.structuredContent.data).toBeNull();
    expect(result.structuredContent.truncationNotice).toContain("Use the fields option");
    expect(result.content[0].text).toContain("END UNTRUSTED POCKETBASE DATA");
  });
});

describe("auth collection options", () => {
  it("keeps option objects so exports can be re-imported", () => {
    const options = { passwordAuth: { enabled: true }, authToken: { duration: 60 } };
    expect(redactSecrets(options)).toEqual(options);
    expect(redactSecrets({ authToken: "abc" })).toEqual({ authToken: "[REDACTED]" });
  });
});

describe("secret key matching", () => {
  it("keeps ordinary fields and redacts secret ones", () => {
    const ordinary = { tokenCount: 5, secretary: "Ann", s3_url: "x", smtpHost: "h" };
    expect(redactSecrets(ordinary)).toEqual(ordinary);
    for (const key of [
      "password",
      "tokenKey",
      "authToken",
      "clientSecret",
      "accessKey",
      "api_key",
      "authorization",
      "cookie",
      "set-cookie",
      "smtp",
      "s3",
    ]) {
      expect(redactSecrets({ [key]: "v" })).toEqual({ [key]: "[REDACTED]" });
    }
  });
});
