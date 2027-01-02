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

  it("neutralizes spreadsheet formula prefixes in strings while keeping negative numbers round-trippable", () => {
    const csv = serializeCsvRows([
      {
        eq: '=HYPERLINK("https://example.com","click")',
        plus: "+cmd",
        minus: "-cmd",
        at: "@SUM(1,2)",
        tab: "\t=1",
        cr: "\r=1",
        amount: -42,
      },
    ]);
    const lines = csv.split("\r\n");
    expect(lines[1]).toContain("'=HYPERLINK(");
    expect(lines[1]).toContain("'+cmd");
    expect(lines[1]).toContain("'-cmd");
    expect(lines[1]).toContain("'@SUM(1,2)");
    expect(lines[1]).toContain("'\t=1");
    expect(lines[1]).toContain("'\r=1");

    const parsed = parseCsvRows(csv, [{ name: "amount", type: "number" }]);
    expect(parsed).toEqual([
      {
        eq: '\'=HYPERLINK("https://example.com","click")',
        plus: "'+cmd",
        minus: "'-cmd",
        at: "'@SUM(1,2)",
        tab: "'\t=1",
        cr: "'\r=1",
        amount: -42,
      },
    ]);
  });
});
