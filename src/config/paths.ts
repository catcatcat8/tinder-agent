import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, chmod } from "node:fs/promises";

export const dataDir = process.env.TINDER_AGENT_DATA ?? join(homedir(), ".tinder-agent");
export const secretsDir = join(dataDir, "secrets");

/** Create the data and secrets dirs with owner-only permissions. */
export async function ensureDirs(): Promise<void> {
  await mkdir(secretsDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  await chmod(secretsDir, 0o700);
}
