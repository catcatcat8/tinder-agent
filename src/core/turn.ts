/** One assistant turn about the current contact: reply to me + drafts + memory updates. */
import { z } from "zod";
import { similarity } from "./text.ts";
import type { DB } from "../db/db.ts";
import { callStructured } from "../llm/structured.ts";
import { buildContactBlock, buildInstructions, discussion } from "./context.ts";
import { addMemory, activeMemory, supersede } from "./memory.ts";
import { getSetting } from "./settings.ts";
import { reconcile } from "./reconcile.ts";
import { touchContact } from "./contacts.ts";

export const TurnResult = z.object({
  reply: z.string(),
  drafts: z.array(z.object({ label: z.string().nullable(), bubbles: z.array(z.string()), translation_ru: z.array(z.string()) })),
  incoming_translation: z.array(z.object({ text: z.string(), ru: z.string() })),
  memory_updates: z.array(
    z.object({
      about: z.enum(["her", "me"]),
      kind: z.enum(["fact", "event", "plan", "preference", "interpretation", "hypothesis"]),
      text: z.string(),
      source: z.enum(["user", "chat"]),
      evidence: z.array(z.number().int()),
    }),
  ),
  lessons: z.array(z.string()),
  obsolete_memory: z.array(z.number().int()),
  reported_sent: z.array(z.string()),
});
export type TurnResult = z.infer<typeof TurnResult>;

export const DEFAULT_TURN_MODEL = "gpt-6.3-astra";

export interface TurnOutcome {
  result: TurnResult;
  userTurnId: number;
  draftIds: number[];
  model: string;
}

/**
 * @param userText what I said (or a description of the upload event), stored as my turn.
 */
export async function runTurn(db: DB, contactId: number, userText: string, uploadId?: number): Promise<TurnOutcome> {
  const model = getSetting(db, "turn_model") ?? DEFAULT_TURN_MODEL;
  const history = discussion(db, contactId);
  const userTurnId = Number(
    db.prepare("INSERT INTO turns (contact_id, role, text, upload_id) VALUES (?, 'user', ?, ?)").run(contactId, userText, uploadId ?? null).lastInsertRowid,
  );
  let result: TurnResult;
  try {
    result = await callStructured(db, {
      profile: "turn",
      model,
      effort: (getSetting(db, "turn_effort") as "low" | "medium" | "high" | undefined) ?? "medium",
      instructions: buildInstructions(db),
      input: [
        { role: "user", content: buildContactBlock(db, contactId) },
        { role: "assistant", content: "Понял, вижу всю историю. Жду." },
        ...history,
        { role: "user", content: userText },
      ],
      schema: TurnResult,
      name: "turn",
    });
  } catch (e) {
    // Keep the discussion consistent: drop my turn if there was no answer.
    db.prepare("DELETE FROM turns WHERE id = ?").run(userTurnId);
    throw e;
  }

  for (const m of result.memory_updates.slice(0, 5)) {
    const kind = m.source === "chat" && m.kind === "fact" && !m.evidence.length ? "interpretation" : m.kind;
    addMemory(db, m.about === "me" ? null : contactId, kind, m.text, m.source === "user" ? "user" : "chat", m.evidence.length ? m.evidence : undefined);
  }
  saveLessons(db, contactId, result.lessons);
  result.obsolete_memory = retire(db, [contactId, null], result.obsolete_memory);
  if (result.reported_sent.length) recordReportedSent(db, contactId, result.reported_sent);

  const draftIds = result.drafts
    .filter((d) => d.bubbles.length)
    .map((d) =>
      Number(
        db.prepare("INSERT INTO drafts (contact_id, bubbles_json, translation_json) VALUES (?, ?, ?)").run(
          contactId, JSON.stringify(d.bubbles), JSON.stringify(d.translation_ru),
        ).lastInsertRowid,
      ),
    );
  touchContact(db, contactId);
  return { result, userTurnId, draftIds, model };
}

/** Store the assistant's message as shown to me, linked to its Telegram message (for reply-binding). */
export function saveAssistantTurn(db: DB, contactId: number, text: string, tgMessageId: number | undefined, model: string, draftIds: number[]): void {
  const id = Number(
    db.prepare("INSERT INTO turns (contact_id, role, text, tg_message_id, model) VALUES (?, 'assistant', ?, ?, ?)").run(contactId, text, tgMessageId ?? null, model).lastInsertRowid,
  );
  for (const d of draftIds) db.prepare("UPDATE drafts SET turn_id = ? WHERE id = ?").run(id, d);
}

/** "I sent X": add to the most recently used thread as reported_sent, then reconcile with drafts. */
export function recordReportedSent(db: DB, contactId: number, texts: string[]): void {
  const t = db.prepare(
    `SELECT t.id FROM threads t LEFT JOIN messages m ON m.thread_id = t.id WHERE t.contact_id = ? GROUP BY t.id ORDER BY MAX(m.id) DESC LIMIT 1`,
  ).get(contactId) as { id: number } | undefined;
  if (!t) return;
  const max = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE thread_id = ?").get(t.id) as { s: number }).s;
  // Already in the history (seen on a screenshot or reported before): my latest messages after her last one.
  const tail = db.prepare("SELECT sender, text FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 15").all(t.id) as { sender: string; text: string }[];
  const mine: string[] = [];
  for (const m of tail) {
    if (m.sender === "her") break;
    if (m.sender === "me") mine.push(m.text);
  }
  const fresh = texts.filter((x) => !mine.some((m) => similarity(m, x) >= 0.9));
  if (!fresh.length) return;
  fresh.forEach((text, i) =>
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, status, source) VALUES (?, ?, 'me', ?, 'reported_sent', 'user')").run(t.id, max + i + 1, text),
  );
  reconcile(db, contactId, fresh);
}

/** My criticism turned into rules for every chat (feedback kind "critique"). */
export function saveLessons(db: DB, contactId: number | null, lessons: string[]): void {
  for (const text of lessons.slice(0, 3).map((l) => l.trim()).filter(Boolean)) {
    db.prepare("INSERT INTO feedback (contact_id, kind, payload_json) VALUES (?, 'critique', ?)").run(contactId, JSON.stringify({ text }));
  }
}

/** Mark memory items outdated, but only ones that belong to the given people (null = me). Returns the ids retired. */
export function retire(db: DB, owners: (number | null)[], ids: number[]): number[] {
  const own = new Set(owners.flatMap((o) => activeMemory(db, o).map((m) => m.id)));
  const done = [...new Set(ids)].filter((id) => own.has(id));
  for (const id of done) supersede(db, id);
  return done;
}
