import { describe, expect, it } from "vitest";
import { generateSeedValue } from "../../src/tools/record-writes.js";

describe("record seed values", () => {
  it("generates values for supported PocketBase field types", () => {
    expect(generateSeedValue({ type: "text" }, 0)).toContain("seed");
    expect(generateSeedValue({ type: "email" }, 0)).toContain("@example.invalid");
    expect(generateSeedValue({ type: "number" }, 2)).toBe(3);
    expect(generateSeedValue({ type: "bool" }, 0)).toBe(true);
    expect(generateSeedValue({ type: "json" }, 0)).toMatchObject({ seed: expect.any(String) });
  });

  it("uses declared select values", () => {
    expect(generateSeedValue({
      type: "select",
      maxSelect: 1,
      values: ["draft", "published"],
    }, 1)).toBe("published");
  });
});
