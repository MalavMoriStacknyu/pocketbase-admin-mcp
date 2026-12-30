import { describe, expect, it } from "vitest";
import {
  parseCsvRows,
  serializeCsvRows,
} from "../../src/tools/record-writes.js";

describe("record import/export helpers", () => {
  it("round-trips quoted CSV fields", () => {
    const source = serializeCsvRows([
      { title: 'Hello, "world"', enabled: true, count: 2 },
    ]);
    expect(parseCsvRows(source)).toEqual([
      { title: 'Hello, "world"', enabled: true, count: 2 },
    ]);
  });

  it("rejects duplicate and missing CSV headers", () => {
    expect(() => parseCsvRows("title,title\none,two")).toThrow("unique");
    expect(() => parseCsvRows(",title\none,two")).toThrow("non-empty");
  });
});
