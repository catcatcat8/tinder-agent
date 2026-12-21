import { readFile, writeFile, rename, open, unlink, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";

/** Read JSON, or null if the file does not exist. */
export async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write with mode 0600. */
export async function writeJsonSecure(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
}

/**
 * Cross-process lock via an exclusive lock file. Used to serialize token refreshes
 * (refresh tokens rotate; two processes refreshing at once would invalidate each other).
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, staleMs = 60_000): Promise<T> {
  const deadline = Date.now() + staleMs;
  for (;;) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = await stat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for lock ${lockPath}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}
