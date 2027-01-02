import { GO_KEYWORDS, GO_TYPES_HEADER, type SchemaCollection } from "./typegen.js";

function goRawBytes(jsonText: string): string {
  // Split on backticks so embedded backticks (e.g. in view queries or rules) cannot break Go raw strings.
  return "[]byte(`" + jsonText.replaceAll("`", "` + \"`\" + `") + "`)";
}

function goCollectionConstructor(type: unknown, name: string): string {
  const literal = JSON.stringify(name);
  if (type === "auth") return `core.NewAuthCollection(${literal})`;
  if (type === "view") return `core.NewViewCollection(${literal})`;
  return `core.NewBaseCollection(${literal})`;
}

/**
 * Generates a modern PocketBase Go (`v0.23+` / `v0.43+`) migration file from live collection schemas,
 * preserving collection IDs, field IDs/options, rules, and indexes.
 */
export function generateGoMigration(
  collections: SchemaCollection[],
  options?: { packageName?: string; singleCollection?: boolean },
): string {
  const packageName = options?.packageName ?? "migrations";
  if (!/^[a-z][a-z0-9_]*$/.test(packageName) || GO_KEYWORDS.has(packageName)) {
    throw new Error(`Invalid Go package name "${packageName}".`);
  }

  if (collections.length === 0) {
    return [
      GO_TYPES_HEADER,
      "",
      `package ${packageName}`,
      "",
      "import (",
      '\t"github.com/pocketbase/pocketbase/core"',
      '\tm "github.com/pocketbase/pocketbase/migrations"',
      ")",
      "",
      "func init() {",
      "\tm.Register(func(app core.App) error {",
      "\t\treturn nil",
      "\t}, func(app core.App) error {",
      "\t\treturn nil",
      "\t})",
      "}",
      "",
    ].join("\n");
  }

  if (options?.singleCollection && collections.length === 1) {
    const col = collections[0]!;
    const jsonText = JSON.stringify(col, null, 2);
    const idOrName = JSON.stringify(typeof col.id === "string" && col.id ? col.id : col.name);
    const ctor = goCollectionConstructor(col.type, col.name);
    return [
      GO_TYPES_HEADER,
      "",
      `package ${packageName}`,
      "",
      "import (",
      '\t"github.com/pocketbase/pocketbase/core"',
      '\tm "github.com/pocketbase/pocketbase/migrations"',
      ")",
      "",
      "func init() {",
      "\tm.Register(func(app core.App) error {",
      `\t\tjsonData := ${goRawBytes(jsonText)}`,
      "",
      `\t\tcollection, err := app.FindCollectionByNameOrId(${idOrName})`,
      "\t\tif err != nil {",
      `\t\t\tcollection = ${ctor}`,
      "\t\t}",
      "\t\tif err := collection.UnmarshalJSON(jsonData); err != nil {",
      "\t\t\treturn err",
      "\t\t}",
      "",
      "\t\treturn app.Save(collection)",
      "\t}, func(app core.App) error {",
      `\t\tcollection, err := app.FindCollectionByNameOrId(${idOrName})`,
      "\t\tif err != nil {",
      "\t\t\treturn nil",
      "\t\t}",
      "",
      "\t\treturn app.Delete(collection)",
      "\t})",
      "}",
      "",
    ].join("\n");
  }

  const jsonText = JSON.stringify(collections, null, 2);
  return [
    GO_TYPES_HEADER,
    "",
    `package ${packageName}`,
    "",
    "import (",
    '\t"encoding/json"',
    "",
    '\t"github.com/pocketbase/pocketbase/core"',
    '\tm "github.com/pocketbase/pocketbase/migrations"',
    ")",
    "",
    "func init() {",
    "\tm.Register(func(app core.App) error {",
    `\t\tjsonData := ${goRawBytes(jsonText)}`,
    "",
    "\t\tcollections := []*core.Collection{}",
    "\t\tif err := json.Unmarshal(jsonData, &collections); err != nil {",
    "\t\t\treturn err",
    "\t\t}",
    "",
    "\t\treturn app.ImportCollections(collections, false)",
    "\t}, func(app core.App) error {",
    "\t\t// Add explicit rollback steps if needed.",
    "\t\treturn nil",
    "\t})",
    "}",
    "",
  ].join("\n");
}
