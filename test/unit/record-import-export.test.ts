import { describe, expect, it } from "vitest";
import {
  assertRecordFileSize,
  parseCsvRows,
  serializeCsvRows,
} from "../../src/tools/record-writes.js";

describe("record import/export helpers", () => {
  it("round-trips quoted CSV fields", () => {
    const source = serializeCsvRows([
      { title: 'Hello, "world"', enabled: true, count: 2 },
    ]);
    const fields = [{ name: "enabled", type: "bool" }, { name: "count", type: "number" }];
    expect(parseCsvRows(source, fields)).toEqual([
      { title: 'Hello, "world"', enabled: true, count: 2 },
    ]);
  });

  it("keeps text columns as text", () => {
    const fields = [{ name: "title", type: "text" }, { name: "tags", type: "select", maxSelect: 3 }];
    expect(parseCsvRows('title,code,tags+\n1.50,9007199254740993,"[""a""]"', fields))
      .toEqual([{ title: "1.50", code: "9007199254740993", "tags+": ["a"] }]);
  });

  it("rejects duplicate and missing CSV headers", () => {
    expect(() => parseCsvRows("title,title\none,two", [])).toThrow("unique");
    expect(() => parseCsvRows(",title\none,two", [])).toThrow("non-empty");
  });

  it("rejects import and export files above 10 MB", () => {
    expect(() => assertRecordFileSize(10 * 1024 * 1024 + 1, "Import"))
      .toThrow("10 MB");
    expect(() => assertRecordFileSize(10 * 1024 * 1024, "Export")).not.toThrow();
  });
});
