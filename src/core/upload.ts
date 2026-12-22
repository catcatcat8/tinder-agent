/** Upload pipeline: extract → resolve contact → merge → reconcile → turn. */
import { tx, type DB } from "../db/db.ts";
import { extractScreens, type Extraction, type Screenshot } from "./extract.ts";
import { resolveContact, pickThread } from "./resolve.ts";
import { addAlias, createContact, getContact, namesOf, nameMatches, threadFor, type Contact } from "./contacts.ts";
import { mergeIntoThread, mergeScreens, type Msg } from "./merge.ts";
import { reconcile, unreconcile, type ReconcileResult } from "./reconcile.ts";
import { runTurn, type TurnOutcome } from "./turn.ts";
import { getSetting, setSetting } from "./settings.ts";
import { normalize } from "./text.ts";

export interface UploadRow {
  id: number;
  contact_id: number | null;
  file_paths_json: string;
  tg_message_ids_json: string;
  caption: string | null;
  extraction_json: string | null;
  status: string;
}

export type UploadOutcome =
  | { kind: "ask"; uploadId: number; candidates: Contact[]; name: string | null; reason: string }
  | { kind: "nothing"; uploadId: number; note: string }
  | {
      kind: "turn";
      uploadId: number;
      contactId: number;
      isNewContact: boolean;
      app: string;
      added: number;
      lastIncoming?: string;
      notes: string[];
      turn: TurnOutcome;
    };

export function createUpload(db: DB, files: string[], tgMessageIds: number[], caption?: string): number {
  return Number(
    db.prepare("INSERT INTO uploads (file_paths_json, tg_message_ids_json, caption) VALUES (?, ?, ?)").run(
      JSON.stringify(files), JSON.stringify(tgMessageIds), caption ?? null,
    ).lastInsertRowid,
  );
}

export function getUpload(db: DB, id: number): UploadRow | undefined {
  return db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as UploadRow | undefined;
}

async function ensureExtraction(db: DB, u: UploadRow): Promise<Extraction> {
  if (u.extraction_json) return JSON.parse(u.extraction_json) as Extraction;
  const ex = await extractScreens(db, JSON.parse(u.file_paths_json) as string[]);
  db.prepare("UPDATE uploads SET extraction_json = ? WHERE id = ?").run(JSON.stringify(ex), u.id);
  return ex;
}

/** Split screenshots by person: consecutive images with the same header (or no header) are one chat. */
export function groupScreens(shots: Screenshot[]): Screenshot[][] {
  const groups: Screenshot[][] = [];
  for (const s of shots) {
    if (s.type === "other") continue;
    const last = groups.at(-1);
    const lastName = last?.find((x) => x.header_name)?.header_name;
    if (last && (!s.header_name || !lastName || normalize(s.header_name) === normalize(lastName))) last.push(s);
    else groups.push([s]);
  }
  return groups;
}

/** If an album holds several people, split it into one upload per person. Returns upload ids to process. */
export async function prepareUpload(db: DB, uploadId: number): Promise<number[]> {
  const u = getUpload(db, uploadId)!;
  const ex = await ensureExtraction(db, u);
  const groups = groupScreens(ex.screenshots);
  if (groups.length <= 1) return [uploadId];
  const files = JSON.parse(u.file_paths_json) as string[];
  const ids = groups.map((g) =>
    Number(
      db.prepare("INSERT INTO uploads (file_paths_json, tg_message_ids_json, caption, extraction_json) VALUES (?, ?, ?, ?)").run(
        JSON.stringify(g.map((s) => files[s.index]).filter(Boolean)), u.tg_message_ids_json, u.caption,
        JSON.stringify({ screenshots: g.map((s, i) => ({ ...s, index: i })) }),
      ).lastInsertRowid,
    ),
  );
  db.prepare("UPDATE uploads SET status = 'split', stats_json = ? WHERE id = ?").run(JSON.stringify({ split_into: ids }), uploadId);
  return ids;
}

/**
 * @param forced contact chosen by me (button) — or "new" with a name.
 */
export async function processUpload(db: DB, uploadId: number, forced?: { contactId: number } | { newName: string }): Promise<UploadOutcome> {
  const u = getUpload(db, uploadId)!;
  const ex = await ensureExtraction(db, u);
  const shots = ex.screenshots.filter((s) => s.type !== "other");
  if (!shots.length) {
    db.prepare("UPDATE uploads SET status = 'failed' WHERE id = ?").run(uploadId);
    return { kind: "nothing", uploadId, note: "Не вижу на картинке ни переписки, ни анкеты." };
  }
  const app = shots.find((s) => s.app !== "unknown")?.app ?? "other";
  const header = shots.find((s) => s.header_name)?.header_name ?? shots.find((s) => s.profile?.name)?.profile?.name ?? null;
  const incoming: Msg[] = mergeScreens(
    shots.map((s) => s.messages.map((m) => ({ sender: m.sender, text: m.text, kind: m.kind, partial: m.partial }))),
  );

  let contactId: number;
  let isNewContact = false;
  if (forced && "contactId" in forced) {
    contactId = forced.contactId;
    // I said who she is: remember the name from the chat header, so next time no question.
    const c = getContact(db, contactId);
    if (c && header && !namesOf(db, c).some((n) => nameMatches(n, header))) addAlias(db, contactId, header);
  }
  else if (forced && "newName" in forced) {
    contactId = createContact(db, forced.newName);
    isNewContact = true;
  } else {
    const r = resolveContact(db, { app, header_name: header, messages: incoming.filter((m): m is Msg & { sender: "me" | "her" } => m.sender !== "system") }, u.caption ?? undefined);
    if (r.kind === "ask") {
      db.prepare("UPDATE uploads SET status = 'awaiting_contact' WHERE id = ?").run(uploadId);
      return { kind: "ask", uploadId, candidates: r.candidates, name: r.name, reason: r.reason };
    }
    if (r.kind === "new") {
      contactId = createContact(db, r.name);
      isNewContact = true;
    } else contactId = r.contactId;
  }

  const asIncoming = incoming.filter((m): m is Msg & { sender: "me" | "her" } => m.sender !== "system");
  const threadId = pickThread(db, contactId, app, asIncoming) ?? threadFor(db, contactId, app === "unknown" ? "other" : app, header);
  const matchDate = shots.find((s) => s.match_date)?.match_date;
  if (matchDate) db.prepare("UPDATE threads SET matched_at = COALESCE(matched_at, ?) WHERE id = ?").run(matchDate, threadId);

  const notes: string[] = [];
  let added = 0;
  let newIds: number[] = [];
  let gap = false;
  let ignoredMsgs: Msg[] = [];
  let droppedRows: Record<string, unknown>[] = [];
  const lastSeqBefore = (db.prepare("SELECT MAX(seq) AS s FROM messages WHERE thread_id = ?").get(threadId) as { s: number | null }).s;
  if (incoming.length) {
    const res = mergeIntoThread(db, threadId, incoming, `upload:${uploadId}`);
    added = res.added;
    newIds = res.newIds;
    gap = res.gap;
    ignoredMsgs = res.ignoredMsgs;
    droppedRows = res.droppedRows;
    if (res.gap) notes.push("не нашёл пересечения с сохранённой перепиской — добавил после разрыва. Если это более ранняя история, /undo");
    if (res.ignored) notes.push(`${res.ignored} сообщ. не совпали с сохранёнными в той же части переписки — оставил сохранённые`);
  }
  for (const s of shots.filter((s) => s.profile)) {
    db.prepare("INSERT INTO profiles (contact_id, upload_id, extracted_json) VALUES (?, ?, ?)").run(contactId, uploadId, JSON.stringify(s.profile));
  }

  const added_rows = newIds.length
    ? (db.prepare(`SELECT id, seq, sender, text FROM messages WHERE id IN (${newIds.map(() => "?").join(",")}) ORDER BY seq`).all(...newIds) as { id: number; seq: number; sender: string; text: string }[])
    : [];
  // Only my messages that landed after this chat's stored history can be replies to my drafts.
  // A new empty thread or no overlap (gap): the order is a guess, so no learning from it.
  const myNew = gap || lastSeqBefore === null ? [] : added_rows.filter((m) => m.sender === "me" && m.seq > lastSeqBefore).map((m) => m.text);
  let rec: ReconcileResult | undefined;
  if (myNew.length) rec = reconcile(db, contactId, myNew);
  const recNote = rec
    ? { sent_as_is: "вижу, что ты отправил мой черновик как есть", sent_edited: "вижу, что ты отправил черновик с правкой — запомнил разницу", replaced: "вижу, что ты написал своё вместо черновика — запомнил" }[rec.status]
    : undefined;
  if (recNote) notes.push(`✍️ ${recNote}`);

  db.prepare("UPDATE uploads SET status = 'done', contact_id = ?, thread_id = ?, stats_json = ? WHERE id = ?").run(
    contactId, threadId, JSON.stringify({ added, newIds, dropped: droppedRows.length ? droppedRows : undefined, reconciled: rec ? { changed: rec.changed, feedbackId: rec.feedbackId } : undefined }), uploadId,
  );
  setSetting(db, "current_contact_id", String(contactId));

  const c = getContact(db, contactId)!;
  const lastIncoming = [...added_rows].reverse().find((m) => m.sender === "her")?.text;
  const hasProfile = shots.some((s) => s.profile);
  const event = [
    `[Я прислал ${shots.length} скриншот(а): ${app}${header ? `, «${header}»` : ""}${isNewContact ? ", новая собеседница" : ""}]`,
    incoming.length
      ? added
        ? `Новых сообщений: ${added} (${added_rows.map((m) => `#${m.id}`).join(", ")}).`
        : ignoredMsgs.length
          ? "Новых сообщений в историю не добавлено."
          : "Новых сообщений нет (всё уже было)."
      : "",
    ignoredMsgs.length
      ? `На скриншоте есть сообщения, которые не сошлись с сохранённой историей в том же месте, поэтому в историю они не попали. Вот что на скрине (учитывай их, но помни, что они не сохранены):\n${ignoredMsgs.map((m) => `${m.sender === "me" ? "Я" : m.sender === "her" ? "Она" : "Система"}: ${m.text}`).join("\n")}`
      : "",
    hasProfile ? "На скриншотах есть анкета (см. Profile)." : "",
    recNote ? `Сверка черновиков: ${recNote}.` : "",
    u.caption ? `Моя подпись: ${u.caption}` : "",
    !u.caption ? (hasProfile && !incoming.length ? "Предложи первое сообщение." : "Что ответить?") : "",
  ].filter(Boolean).join("\n");

  const turn = await runTurn(db, contactId, event, uploadId);
  return { kind: "turn", uploadId, contactId: c.id, isNewContact, app, added, lastIncoming, notes, turn };
}

/** Roll back the last finished upload: its messages, profile and the turn about it. */
export function undoLastUpload(db: DB): { uploadId: number; contactName: string; removed: number } | undefined {
  const u = db.prepare("SELECT id, contact_id, stats_json FROM uploads WHERE status = 'done' ORDER BY id DESC LIMIT 1").get() as { id: number; contact_id: number; stats_json: string | null } | undefined;
  if (!u) return undefined;
  const stats = u.stats_json ? (JSON.parse(u.stats_json) as { reconciled?: { changed: number[]; feedbackId?: number }; dropped?: Record<string, unknown>[] }) : {};
  const name = getContact(db, u.contact_id)?.name ?? "?";
  // All or nothing: a half-undone upload would leave the history inconsistent.
  return tx(db, () => {
    if (stats.reconciled) unreconcile(db, stats.reconciled);
    const removed = Number(db.prepare("DELETE FROM messages WHERE source_ref = ?").run(`upload:${u.id}`).changes);
    // "I sent ..." messages this upload replaced: put them back as they were.
    for (const r of stats.dropped ?? []) {
      const cols = Object.keys(r);
      db.prepare(`INSERT OR IGNORE INTO messages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((k) => r[k]) as (string | number | null)[]));
    }
    db.prepare("DELETE FROM profiles WHERE upload_id = ?").run(u.id);
    const userTurn = db.prepare("SELECT id FROM turns WHERE upload_id = ? ORDER BY id LIMIT 1").get(u.id) as { id: number } | undefined;
    if (userTurn) {
      const next = db.prepare("SELECT id FROM turns WHERE contact_id = ? AND id > ? AND role = 'assistant' ORDER BY id LIMIT 1").get(u.contact_id, userTurn.id) as { id: number } | undefined;
      if (next) {
        db.prepare("UPDATE drafts SET status = 'discarded', turn_id = NULL WHERE turn_id = ?").run(next.id);
        db.prepare("DELETE FROM turns WHERE id = ?").run(next.id);
      }
      db.prepare("DELETE FROM turns WHERE id = ?").run(userTurn.id);
    }
    db.prepare("UPDATE uploads SET status = 'reverted' WHERE id = ?").run(u.id);
    // A contact created by this upload and now empty goes away too.
    const left = db.prepare("SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.contact_id = ?").get(u.contact_id) as { n: number };
    const otherUploads = db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE contact_id = ? AND status = 'done'").get(u.contact_id) as { n: number };
    if (left.n === 0 && otherUploads.n === 0) {
      // Children before parents: feedback -> drafts -> turns.
      for (const t of ["feedback", "drafts", "summaries", "turns", "memory_items", "profiles", "dossiers"]) db.prepare(`DELETE FROM ${t} WHERE contact_id = ?`).run(u.contact_id);
      db.prepare("UPDATE uploads SET contact_id = NULL, thread_id = NULL WHERE contact_id = ? OR thread_id IN (SELECT id FROM threads WHERE contact_id = ?)").run(u.contact_id, u.contact_id);
      db.prepare("DELETE FROM threads WHERE contact_id = ?").run(u.contact_id);
      db.prepare("DELETE FROM contacts WHERE id = ?").run(u.contact_id);
      if (getSetting(db, "current_contact_id") === String(u.contact_id)) setSetting(db, "current_contact_id", null);
    }
    return { uploadId: u.id, contactName: name, removed };
  });
}
