import type { DB } from "../db/db.ts";
import { nameScore } from "./names.ts";

export interface Contact { id: number; name: string; status: string; aliases: string[]; last_activity_at: string | null }

export function listContacts(db: DB, includeArchived = false): Contact[] {
  return (db.prepare(`SELECT id, name, status, aliases_json, last_activity_at FROM contacts ${includeArchived ? "" : "WHERE status != 'archived'"} ORDER BY COALESCE(last_activity_at, created_at) DESC`).all() as {
    id: number; name: string; status: string; aliases_json: string; last_activity_at: string | null;
  }[]).map((r) => ({ id: r.id, name: r.name, status: r.status, aliases: JSON.parse(r.aliases_json) as string[], last_activity_at: r.last_activity_at }));
}

export function getContact(db: DB, id: number): Contact | undefined {
  return listContacts(db, true).find((c) => c.id === id);
}

/** All names a contact is known by: name, aliases, display names in threads. */
export function namesOf(db: DB, c: Contact): string[] {
  const shown = (db.prepare("SELECT DISTINCT display_name FROM threads WHERE contact_id = ? AND display_name IS NOT NULL").all(c.id) as { display_name: string }[]).map((r) => r.display_name);
  return [...new Set([c.name, ...c.aliases, ...shown])];
}

/** Strict enough to identify a person from a screenshot header: same name in any script, or a longer form. */
export function nameMatches(a: string, b: string): boolean {
  return nameScore(a, b) === 2;
}

/**
 * Contacts mentioned by name in what I typed (caption, /c argument).
 * sure = same name / other script / case ending; probable = typo-level match, to be confirmed by me.
 */
export function searchByName(db: DB, query: string): { sure: Contact[]; probable: Contact[] } {
  const words = query.split(/[\s,.!?:;()"«»]+/).filter(Boolean);
  const scored = listContacts(db, true).map((c) => ({
    c,
    score: Math.max(0, ...namesOf(db, c).flatMap((n) => [nameScore(n, query), ...words.map((w) => nameScore(n, w))])),
  }));
  return { sure: scored.filter((x) => x.score === 2).map((x) => x.c), probable: scored.filter((x) => x.score === 1).map((x) => x.c) };
}

/** Only sure matches: safe for routing screenshots and writing memory. */
export function findByName(db: DB, query: string): Contact[] {
  return searchByName(db, query).sure;
}

export function createContact(db: DB, name: string): number {
  return Number(db.prepare("INSERT INTO contacts (name) VALUES (?)").run(name).lastInsertRowid);
}

export function addAlias(db: DB, id: number, alias: string): void {
  const c = getContact(db, id);
  if (!c || c.aliases.includes(alias)) return;
  db.prepare("UPDATE contacts SET aliases_json = ? WHERE id = ?").run(JSON.stringify([...c.aliases, alias]), id);
}

export function threadFor(db: DB, contactId: number, platform: string, displayName?: string | null): number {
  const t = db.prepare("SELECT id FROM threads WHERE contact_id = ? AND platform = ? ORDER BY id LIMIT 1").get(contactId, platform) as { id: number } | undefined;
  if (t) return t.id;
  return Number(db.prepare("INSERT INTO threads (contact_id, platform, display_name) VALUES (?, ?, ?)").run(contactId, platform, displayName ?? null).lastInsertRowid);
}

export function touchContact(db: DB, id: number): void {
  db.prepare("UPDATE contacts SET last_activity_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
}
