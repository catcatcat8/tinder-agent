/** Render a contact's full history for the model. Message ids are global (messages.id) so the model can cite them. */
import type { DB } from "../db/db.ts";

export interface Row { id: number; thread_id: number; platform: string; sender: string; text: string; sent_at: string | null; status?: string; gap_before?: number; hidden_before?: number }

export function contactMessages(db: DB, contactId: number): Row[] {
  return db
    .prepare(
      `SELECT m.id, m.thread_id, t.platform, m.sender, m.text, m.sent_at, m.status, m.gap_before
         FROM messages m JOIN threads t ON t.id = m.thread_id
        WHERE t.contact_id = ?
        -- threads one after another (by their first message), then in thread order;
        -- avoids mixing UTC and local timestamps from different exports
        ORDER BY (SELECT MIN(substr(sent_at, 1, 10)) FROM messages WHERE thread_id = m.thread_id), m.thread_id, m.seq`,
    )
    .all(contactId) as unknown as Row[];
}

/** "#123 2026-11-08 19:53 [telegram] me: text". Times: UTC ones are shown in +07:00, the user's usual zone. */
export function renderTranscript(rows: Row[]): string {
  let lastPlatform = "";
  const lines: string[] = [];
  for (const r of rows) {
    let t = "";
    if (r.sent_at) {
      t = r.sent_at.endsWith("Z")
        ? new Date(Date.parse(r.sent_at) + 7 * 3600_000).toISOString().slice(0, 16).replace("T", " ")
        : r.sent_at.slice(0, 16).replace("T", " ");
    }
    if (r.platform !== lastPlatform) {
      lines.push(`--- ${r.platform} ---`);
      lastPlatform = r.platform;
    }
    if (r.hidden_before) lines.push(`[…${r.hidden_before} earlier messages not shown here: they are covered by the dossier story above…]`);
    if (r.gap_before) lines.push("[…пропуск: часть переписки не видна…]");
    const flag = r.status === "partial" ? " [обрезано]" : r.status === "reported_sent" ? " [со слов: отправлено]" : "";
    lines.push(`#${r.id} ${t} ${r.sender}${flag}: ${r.text.replace(/\n/g, " ⏎ ")}`);
  }
  return lines.join("\n");
}

/** One rendered line's cost, for budgeting (same shape as renderTranscript). */
export function rowCost(r: Row): number {
  return Math.ceil((r.text.length + 30) / 3);
}

/** Mark hidden runs on the rows that stay, so the transcript says where something was left out. */
export function withHiddenMarks(all: Row[], shown: Row[]): Row[] {
  const keep = new Set(shown.map((r) => r.id));
  const out: Row[] = [];
  let hidden = 0;
  for (const r of all) {
    if (!keep.has(r.id)) {
      hidden++;
      continue;
    }
    out.push(hidden ? { ...r, hidden_before: hidden } : r);
    hidden = 0;
  }
  return out;
}
