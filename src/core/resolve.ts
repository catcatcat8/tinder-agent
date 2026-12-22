/**
 * ContactResolver: who is on these screenshots? Message overlap is the main signal; the name is secondary.
 * When unsure it asks instead of guessing: mixing two people is the worst failure.
 */
import type { DB } from "../db/db.ts";
import { listContacts, namesOf, nameMatches, findByName, type Contact } from "./contacts.ts";
import { isSubstantive, normalize, similarity } from "./text.ts";
import { getSetting } from "./settings.ts";

export type Resolution =
  | { kind: "contact"; contactId: number; reason: string }
  | { kind: "new"; name: string }
  | { kind: "ask"; candidates: Contact[]; name: string | null; reason: string };

interface IncomingMsg { sender: "me" | "her"; text: string }

function countOverlap(stored: { sender: string; text: string }[], msgs: IncomingMsg[]): number {
  const bySender = { me: [] as string[], her: [] as string[] };
  for (const s of stored) if ((s.sender === "me" || s.sender === "her") && isSubstantive(s.text)) bySender[s.sender].push(s.text);
  const exact = { me: new Set(bySender.me.map(normalize)), her: new Set(bySender.her.map(normalize)) };
  let n = 0;
  for (const m of msgs) {
    if (!isSubstantive(m.text)) continue;
    const nm = normalize(m.text);
    if (exact[m.sender].has(nm)) { n++; continue; }
    if (bySender[m.sender].some((t) => Math.abs(t.length - m.text.length) <= m.text.length * 0.2 && similarity(t, m.text) >= 0.9)) n++;
  }
  return n;
}

function overlapCount(db: DB, contactId: number, msgs: IncomingMsg[]): number {
  const stored = db
    .prepare("SELECT m.sender, m.text FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.contact_id = ?")
    .all(contactId) as { sender: string; text: string }[];
  return countOverlap(stored, msgs);
}

/** Which of her threads do these messages belong to? Overlap first, then the app, then the most recent. */
export function pickThread(db: DB, contactId: number, app: string, msgs: IncomingMsg[]): number | undefined {
  const threads = db.prepare(
    "SELECT t.id, t.platform, MAX(m.id) AS last FROM threads t LEFT JOIN messages m ON m.thread_id = t.id WHERE t.contact_id = ? GROUP BY t.id ORDER BY last DESC",
  ).all(contactId) as { id: number; platform: string; last: number | null }[];
  const scored = threads
    .map((t) => ({ t, n: countOverlap(db.prepare("SELECT sender, text FROM messages WHERE thread_id = ?").all(t.id) as { sender: string; text: string }[], msgs) }))
    .sort((a, b) => b.n - a.n);
  if (scored[0] && scored[0].n > 0) return scored[0].t.id;
  const known = !["other", "unknown"].includes(app);
  if (known) return threads.find((t) => t.platform === app)?.id; // undefined → create a new thread for this app
  return threads[0]?.id;
}

export function resolveContact(
  db: DB,
  group: { app: string; header_name: string | null; messages: IncomingMsg[] },
  caption?: string,
): Resolution {
  // 1. The user named her in the caption.
  if (caption) {
    const named = findByName(db, caption);
    if (named.length === 1) return { kind: "contact", contactId: named[0]!.id, reason: "по подписи" };
  }
  const contacts = listContacts(db, true);
  // 2. Overlapping messages.
  const substantive = group.messages.filter((m) => isSubstantive(m.text));
  if (substantive.length) {
    const scored = contacts.map((c) => ({ c, n: overlapCount(db, c.id, group.messages) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
    const need = substantive.length === 1 ? 1 : 2;
    const top = scored[0];
    if (top && top.n >= need && (!scored[1] || scored[1].n < top.n)) return { kind: "contact", contactId: top.c.id, reason: `совпало ${top.n} сообщ.` };
    if (top && scored[1] && scored[1].n === top.n) {
      // A tie on common lines ("How are you"): the chat header's name decides, if it points to one of them.
      const tied = scored.filter((x) => x.n === top.n).map((x) => x.c);
      if (group.header_name) {
        const named = tied.filter((c) => namesOf(db, c).some((n) => nameMatches(n, group.header_name!)));
        if (named.length === 1) return { kind: "contact", contactId: named[0]!.id, reason: "по имени среди совпавших" };
      }
      const cur = Number(getSetting(db, "current_contact_id"));
      const ordered = [...tied.filter((c) => c.id === cur), ...tied.filter((c) => c.id !== cur)];
      return { kind: "ask", candidates: ordered.slice(0, 4), name: group.header_name, reason: "одинаковые фразы есть в нескольких переписках" };
    }
  }
  // 3. Name (+ app).
  if (group.header_name) {
    const byName = contacts.filter((c) => namesOf(db, c).some((n) => nameMatches(n, group.header_name!)));
    if (byName.length === 1) {
      const c = byName[0]!;
      const hasApp = (db.prepare("SELECT 1 FROM threads WHERE contact_id = ? AND platform = ?").get(c.id, group.app) as unknown) !== undefined;
      if (hasApp) return { kind: "contact", contactId: c.id, reason: "по имени и приложению" };
      return { kind: "ask", candidates: [c], name: group.header_name, reason: `${c.name} есть, но не в ${group.app}` };
    }
    if (byName.length > 1) return { kind: "ask", candidates: byName.slice(0, 4), name: group.header_name, reason: "несколько с таким именем" };
    return { kind: "new", name: group.header_name };
  }
  return { kind: "ask", candidates: contacts.slice(0, 5), name: null, reason: "имя не видно и совпадений нет" };
}
