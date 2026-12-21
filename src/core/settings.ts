import type { DB } from "../db/db.ts";

export function getSetting(db: DB, key: string): string | undefined {
  return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

export function setSetting(db: DB, key: string, value: string | null): void {
  if (value === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function currentContactId(db: DB): number | undefined {
  const v = getSetting(db, "current_contact_id");
  return v ? Number(v) : undefined;
}
