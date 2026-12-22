/**
 * DraftReconciler: which proposed drafts did I actually send? Compares my new messages (from screenshots
 * or "I sent ...") with the latest proposed drafts. Edit pairs become learning signals.
 * A message that does not resemble any draft is NOT treated as "wrote my own instead": it may be about
 * something else entirely (hours later, a new topic). Those drafts are just closed, nothing is learned.
 */
import type { DB } from "../db/db.ts";
import { similarity, wordSimilarity } from "./text.ts";

interface DraftRow { id: number; bubbles_json: string }

export interface ReconcileResult {
  draftId: number;
  status: "sent_as_is" | "sent_edited" | "unused";
  /** Every draft this call moved out of 'proposed' (so an undo can put them back). */
  changed: number[];
  feedbackId?: number;
}

export function reconcile(db: DB, contactId: number, myNewTexts: string[]): ReconcileResult | undefined {
  if (!myNewTexts.length) return undefined;
  const drafts = db
    .prepare("SELECT id, bubbles_json FROM drafts WHERE contact_id = ? AND status = 'proposed' ORDER BY id DESC LIMIT 4")
    .all(contactId) as unknown as DraftRow[];
  if (!drafts.length) return undefined;
  const sent = myNewTexts.join("\n");
  const scored = drafts
    .map((d) => {
      const bubbles = JSON.parse(d.bubbles_json) as string[];
      return { d, bubbles, score: Math.max(similarity(bubbles.join("\n"), sent), Math.min(wordSimilarity(bubbles.join(" "), sent), 0.9)) };
    })
    .sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  const changed = drafts.map((d) => d.id);
  if (best.score < 0.55) {
    db.prepare("UPDATE drafts SET status = 'discarded' WHERE contact_id = ? AND status = 'proposed'").run(contactId);
    return { draftId: best.d.id, status: "unused", changed };
  }
  const status: ReconcileResult["status"] = best.score >= 0.92 ? "sent_as_is" : "sent_edited";
  const target = best;
  db.prepare("UPDATE drafts SET status = ?, sent_json = ? WHERE id = ?").run(status, JSON.stringify(myNewTexts), target.d.id);
  // Other open drafts are now stale.
  db.prepare("UPDATE drafts SET status = 'discarded' WHERE contact_id = ? AND status = 'proposed'").run(contactId);
  let feedbackId: number | undefined;
  if (status === "sent_edited") {
    feedbackId = Number(db.prepare("INSERT INTO feedback (contact_id, draft_id, kind, payload_json) VALUES (?, ?, 'edit_pair', ?)").run(
      contactId, target.d.id, JSON.stringify({ draft: target.bubbles, sent: myNewTexts }),
    ).lastInsertRowid);
  }
  return { draftId: target.d.id, status, changed, feedbackId };
}

/** Undo what reconcile() did: drafts back to 'proposed', its learning signal removed. */
export function unreconcile(db: DB, r: Pick<ReconcileResult, "changed" | "feedbackId">): void {
  if (r.feedbackId) db.prepare("DELETE FROM feedback WHERE id = ?").run(r.feedbackId);
  for (const id of r.changed) db.prepare("UPDATE drafts SET status = 'proposed', sent_json = NULL WHERE id = ?").run(id);
}
