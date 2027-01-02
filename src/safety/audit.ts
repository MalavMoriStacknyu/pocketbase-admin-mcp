import { chmod, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { redactSecrets } from "../util/output.js";

export async function appendAudit(
  stateDir: string,
  entry: {
    instance: string;
    tool: string;
    arguments: unknown;
    outcome: "success" | "failure" | "denied";
  },
): Promise<void> {
  const path = join(stateDir, "audit.jsonl");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const handle = await open(path, "a", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify({
      time: new Date().toISOString(),
      ...entry,
      arguments: redactSecrets(entry.arguments),
    })}\n`);
  } finally {
    await handle.close();
  }
}
