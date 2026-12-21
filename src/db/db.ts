import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../config/paths.ts";

export type DB = DatabaseSync;

const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

export function dbPath(): string {
  return join(dataDir, "agent.sqlite");
}

/** Open (and migrate) the database. Pass ":memory:" in tests. */
export function openDb(path = dbPath()): DB {
  const isFile = path !== ":memory:";
  const fresh = isFile && !existsSync(path);
  const db = new DatabaseSync(path);
  if (fresh) chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    const version = Number(f.split("_")[0]);
    if (version <= current) continue;
    db.exec("BEGIN");
    try {
      db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
    }
  }
}

/** Run fn in a transaction. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
