import { describe, it, expect } from "vitest";
import { openDb, type DB } from "../src/db/db.ts";
import { undoLastUpload } from "../src/core/upload.ts";
import { setSetting, currentContactId } from "../src/core/settings.ts";

/** A contact created by one screenshot upload, with a full bot turn: drafts and feedback point at it. */
function seed(db: DB, withOlderMessage = false): { contact: number; upload: number } {
  const contact = Number(db.prepare("INSERT INTO contacts (name) VALUES ('Lena')").run().lastInsertRowid);
  const thread = Number(db.prepare("INSERT INTO threads (contact_id, platform) VALUES (?, 'tinder')").run(contact).lastInsertRowid);
  if (withOlderMessage) db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source) VALUES (?, 0, 'her', 'older', 'import')").run(thread);
  const upload = Number(db.prepare("INSERT INTO uploads (contact_id, thread_id, tg_message_ids_json, file_paths_json, status) VALUES (?, ?, '[]', '[]', 'done')").run(contact, thread).lastInsertRowid);
  db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source, source_ref) VALUES (?, 1, 'her', 'hi there', 'screenshot', ?)").run(thread, `upload:${upload}`);
  db.prepare("INSERT INTO turns (contact_id, role, text, upload_id) VALUES (?, 'user', 'screens', ?)").run(contact, upload);
  const asst = Number(db.prepare("INSERT INTO turns (contact_id, role, text) VALUES (?, 'assistant', 'reply')").run(contact).lastInsertRowid);
  const draft = Number(db.prepare("INSERT INTO drafts (contact_id, turn_id, bubbles_json) VALUES (?, ?, '[\"hey\"]')").run(contact, asst).lastInsertRowid);
  db.prepare("INSERT INTO feedback (contact_id, draft_id, kind, payload_json) VALUES (?, ?, 'replaced', '{}')").run(contact, draft);
  db.prepare("INSERT INTO summaries (scope, contact_id, upto_id, text) VALUES ('discussion', ?, ?, 'summary')").run(contact, asst);
  setSetting(db, "current_contact_id", String(contact));
  return { contact, upload };
}

describe("undo last upload", () => {
  it("removes a contact that only this upload created, without FK errors", () => {
    const db = openDb(":memory:");
    const { contact, upload } = seed(db);
    const r = undoLastUpload(db);
    expect(r).toMatchObject({ uploadId: upload, contactName: "Lena", removed: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE id = ?").get(contact)).toEqual({ n: 0 });
    expect(db.prepare("SELECT status, contact_id, thread_id FROM uploads WHERE id = ?").get(upload)).toEqual({ status: "reverted", contact_id: null, thread_id: null });
    expect(currentContactId(db)).toBeUndefined();
    expect(undoLastUpload(db)).toBeUndefined();
  });

  it("keeps a contact that has other history, drops only the upload and its turn", () => {
    const db = openDb(":memory:");
    const { contact } = seed(db, true);
    undoLastUpload(db);
    expect(db.prepare("SELECT text FROM messages").all()).toEqual([{ text: "older" }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM turns").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT status, turn_id FROM drafts").get()).toEqual({ status: "discarded", turn_id: null });
    expect(currentContactId(db)).toBe(contact);
  });
});

describe("undo reverts learning from the upload", () => {
  it("puts drafts back to proposed and removes the feedback it created", () => {
    const db = openDb(":memory:");
    const contact = Number(db.prepare("INSERT INTO contacts (name) VALUES ('Daria')").run().lastInsertRowid);
    const thread = Number(db.prepare("INSERT INTO threads (contact_id, platform) VALUES (?, 'instagram')").run(contact).lastInsertRowid);
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source) VALUES (?, 0, 'her', 'older', 'import')").run(thread);
    const d1 = Number(db.prepare("INSERT INTO drafts (contact_id, bubbles_json, status, sent_json) VALUES (?, '[\"a\"]', 'replaced', '[\"x\"]')").run(contact).lastInsertRowid);
    const d2 = Number(db.prepare("INSERT INTO drafts (contact_id, bubbles_json, status) VALUES (?, '[\"b\"]', 'discarded')").run(contact).lastInsertRowid);
    const fb = Number(db.prepare("INSERT INTO feedback (contact_id, draft_id, kind, payload_json) VALUES (?, ?, 'replaced', '{}')").run(contact, d1).lastInsertRowid);
    const stats = JSON.stringify({ added: 1, newIds: [], reconciled: { changed: [d1, d2], feedbackId: fb } });
    const upload = Number(db.prepare("INSERT INTO uploads (contact_id, thread_id, tg_message_ids_json, file_paths_json, status, stats_json) VALUES (?, ?, '[]', '[]', 'done', ?)").run(contact, thread, stats).lastInsertRowid);
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source, source_ref) VALUES (?, 1, 'me', 'x', 'screenshot', ?)").run(thread, `upload:${upload}`);
    undoLastUpload(db);
    expect(db.prepare("SELECT id, status, sent_json FROM drafts ORDER BY id").all()).toEqual([
      { id: d1, status: "proposed", sent_json: null },
      { id: d2, status: "proposed", sent_json: null },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM feedback").get()).toEqual({ n: 0 });
  });
});
