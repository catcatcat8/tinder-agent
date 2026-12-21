/** Write imported threads into the DB. Re-importing the same export is a no-op; a newer export adds only new messages. */
import type { DB } from "../db/db.ts";
import { tx } from "../db/db.ts";
import type { ImportedThread } from "./types.ts";

export interface StoreResult {
  contactId: number;
  threadId: number;
  added: number;
  skipped: number;
  newContact: boolean;
}

export function storeThread(db: DB, t: ImportedThread, opts: { importId: number; contactId?: number }): StoreResult {
  return tx(db, () => {
    let thread = db
      .prepare("SELECT id, contact_id FROM threads WHERE platform = ? AND external_id = ?")
      .get(t.platform, t.externalId) as { id: number; contact_id: number } | undefined;
    let newContact = false;
    if (!thread) {
      let contactId = opts.contactId;
      if (contactId === undefined) {
        contactId = Number(db.prepare("INSERT INTO contacts (name) VALUES (?)").run(t.title).lastInsertRowid);
        newContact = true;
      } else if (!db.prepare("SELECT 1 FROM contacts WHERE id = ?").get(contactId)) {
        throw new Error(`Contact ${contactId} does not exist`);
      }
      const id = Number(
        db
          .prepare("INSERT INTO threads (contact_id, platform, display_name, external_id) VALUES (?, ?, ?, ?)")
          .run(contactId, t.platform, t.title, t.externalId).lastInsertRowid,
      );
      thread = { id, contact_id: contactId };
    } else if (opts.contactId !== undefined && opts.contactId !== thread.contact_id) {
      throw new Error(`Thread already belongs to contact ${thread.contact_id}; use "link" to move it`);
    }

    const existing = new Set(
      (db.prepare("SELECT external_id FROM messages WHERE thread_id = ?").all(thread.id) as { external_id: string }[]).map(
        (r) => r.external_id,
      ),
    );
    const maxSeq = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE thread_id = ?").get(thread.id) as { m: number }).m;
    const ins = db.prepare(
      `INSERT INTO messages (thread_id, seq, sender, text, kind, sent_at, source, source_ref, external_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let seq = maxSeq;
    let added = 0;
    for (const m of t.messages) {
      if (existing.has(m.externalId)) continue;
      seq += 1;
      ins.run(thread.id, seq, m.sender, m.text, m.kind, m.sentAt ?? null, `import:${t.platform}`, String(opts.importId), m.externalId);
      added++;
    }
    const last = t.messages.at(-1)?.sentAt;
    if (last) {
      db.prepare("UPDATE contacts SET last_activity_at = MAX(COALESCE(last_activity_at, ''), ?) WHERE id = ?").run(last, thread.contact_id);
    }
    return { contactId: thread.contact_id, threadId: thread.id, added, skipped: t.messages.length - added, newContact };
  });
}

/** Move a thread to another contact (same person on another platform). Deletes the old contact if it is left empty. */
export function linkThread(db: DB, threadId: number, toContactId: number): void {
  tx(db, () => {
    const t = db.prepare("SELECT contact_id FROM threads WHERE id = ?").get(threadId) as { contact_id: number } | undefined;
    if (!t) throw new Error(`Thread ${threadId} not found`);
    if (!db.prepare("SELECT 1 FROM contacts WHERE id = ?").get(toContactId)) throw new Error(`Contact ${toContactId} not found`);
    db.prepare("UPDATE threads SET contact_id = ? WHERE id = ?").run(toContactId, threadId);
    const left = db.prepare("SELECT COUNT(*) AS n FROM threads WHERE contact_id = ?").get(t.contact_id) as { n: number };
    if (left.n === 0) {
      // The old contact was only this thread: its memory belongs to the merged person.
      db.prepare("UPDATE memory_items SET contact_id = ? WHERE contact_id = ?").run(toContactId, t.contact_id);
      db.prepare("DELETE FROM contacts WHERE id = ?").run(t.contact_id);
    }
    db.prepare(
      `UPDATE contacts SET last_activity_at = (
         SELECT MAX(m.sent_at) FROM messages m JOIN threads th ON th.id = m.thread_id WHERE th.contact_id = contacts.id)
       WHERE id = ?`,
    ).run(toContactId);
  });
}
