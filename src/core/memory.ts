import type { DB } from "../db/db.ts";

export type MemoryKind = "fact" | "interpretation" | "hypothesis" | "event" | "plan" | "preference";
export type MemorySource = "user" | "chat" | "profile" | "model";

export interface MemoryItem {
  id: number;
  contact_id: number | null;
  kind: MemoryKind;
  text: string;
  source: MemorySource;
  created_at: string;
}

/** contactId null = about me. */
export function addMemory(db: DB, contactId: number | null, kind: MemoryKind, text: string, source: MemorySource = "user", evidence?: number[]): number {
  return Number(
    db
      .prepare("INSERT INTO memory_items (contact_id, kind, text, source, evidence_json) VALUES (?, ?, ?, ?, ?)")
      .run(contactId, kind, text, source, evidence ? JSON.stringify(evidence) : null).lastInsertRowid,
  );
}

export function activeMemory(db: DB, contactId: number | null): MemoryItem[] {
  return (contactId === null
    ? db.prepare("SELECT * FROM memory_items WHERE contact_id IS NULL AND status = 'active' ORDER BY id").all()
    : db.prepare("SELECT * FROM memory_items WHERE contact_id = ? AND status = 'active' ORDER BY id").all(contactId)) as unknown as MemoryItem[];
}

export function supersede(db: DB, id: number): void {
  db.prepare("UPDATE memory_items SET status = 'superseded' WHERE id = ?").run(id);
}
