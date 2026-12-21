/**
 * DraftReconciler: which proposed drafts did I actually send? Compares my new messages (from screenshots
 * or "I sent ...") with the latest proposed drafts. Edit pairs become learning signals.
 */
import type { DB } from "../db/db.ts";
import { similarity } from "./text.ts";

interface DraftRow { id: number; bubbles_json: string }

export interface ReconcileResult { draftId: number; status: "sent_as_is" | "sent_edited" | "replaced" }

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
      return { d, bubbles, score: similarity(bubbles.join("\n"), sent) };
    })
    .sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  const status: ReconcileResult["status"] = best.score >= 0.92 ? "sent_as_is" : best.score >= 0.55 ? "sent_edited" : "replaced";
  const target = status === "replaced" ? scored.find((s) => s.d.id === Math.max(...drafts.map((d) => d.id)))! : best;
  db.prepare("UPDATE drafts SET status = ?, sent_json = ? WHERE id = ?").run(status, JSON.stringify(myNewTexts), target.d.id);
  // Other open drafts are now stale.
  db.prepare("UPDATE drafts SET status = 'discarded' WHERE contact_id = ? AND status = 'proposed'").run(contactId);
  if (status !== "sent_as_is") {
    db.prepare("INSERT INTO feedback (contact_id, draft_id, kind, payload_json) VALUES (?, ?, ?, ?)").run(
      contactId, target.d.id, status === "sent_edited" ? "edit_pair" : "replaced",
      JSON.stringify({ draft: target.bubbles, sent: myNewTexts }),
    );
  }
  return { draftId: target.d.id, status };
}
