import { describe, it, expect } from "vitest";
import { mergeMessages, mergeIntoThread, threadMessages, type Msg } from "../src/core/merge.ts";
import { recordReportedSent } from "../src/core/turn.ts";
import { resolveContact } from "../src/core/resolve.ts";
import { openDb, type DB } from "../src/db/db.ts";
import { setSetting } from "../src/core/settings.ts";

const me = (text: string, extra: Partial<Msg> = {}): Msg => ({ sender: "me", text, ...extra });
const her = (text: string, extra: Partial<Msg> = {}): Msg => ({ sender: "her", text, ...extra });
const texts = (xs: Msg[]) => xs.map((m) => `${m.sender}:${m.text}`);

function thread(db: DB, name: string, rows: [string, string, string?][]): { contact: number; thread: number } {
  const contact = Number(db.prepare("INSERT INTO contacts (name) VALUES (?)").run(name).lastInsertRowid);
  const t = Number(db.prepare("INSERT INTO threads (contact_id, platform) VALUES (?, 'instagram')").run(contact).lastInsertRowid);
  rows.forEach(([sender, text, status], i) =>
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, status, source) VALUES (?, ?, ?, ?, ?, 'import')").run(t, i + 1, sender, text, status ?? "observed"),
  );
  return { contact, thread: t };
}

describe("a screenshot wins over my unconfirmed 'I sent ...'", () => {
  it("appends her new messages even when a duplicate reported message sits at the end", () => {
    const base = [me("Which city should we see first?"), me("How was your day", { id: 1 }), me("How was your day", { id: 2, reported: true })];
    const inc = [me("How was your day"), her("i caught a cold"), her("fever all night"), me("Oh no, feeling better now?")];
    const r = mergeMessages(base, inc);
    expect(r.ignored).toBe(0);
    expect(r.added).toBe(3);
    expect(texts(r.items.filter((x) => x.isNew))).toEqual(["her:i caught a cold", "her:fever all night", "me:Oh no, feeling better now?"]);
  });

  it("replaces a reported message that the screenshot shows differently", () => {
    const base = [her("so what are you up to tonight"), me("Maybe a movie later", { reported: true })];
    const inc = [her("so what are you up to tonight"), me("Dinner with friends, you?"), her("same lol")];
    const r = mergeMessages(base, inc);
    expect(r.ignored).toBe(0);
    expect(r.dropped.map((d) => d.text)).toEqual(["Maybe a movie later"]);
    expect(texts(r.items)).toEqual(["her:so what are you up to tonight", "me:Dinner with friends, you?", "her:same lol"]);
  });

  it("still keeps stored screenshot messages over a conflicting screenshot", () => {
    const base = [her("so what are you up to tonight"), me("Dinner with friends, you?")];
    const inc = [her("so what are you up to tonight"), me("Something totally different here"), her("same lol")];
    const r = mergeMessages(base, inc);
    expect(r.ignored).toBe(2);
    expect(texts(r.ignoredMsgs)).toEqual(["me:Something totally different here", "her:same lol"]);
  });

  it("writes it to the DB: the dropped row is deleted, new ones are added after the overlap", () => {
    const db = openDb(":memory:");
    const { thread: t } = thread(db, "Lina", [["her", "so what are you up to tonight"], ["me", "Maybe a movie later", "reported_sent"]]);
    const res = mergeIntoThread(db, t, [her("so what are you up to tonight"), me("Dinner with friends, you?"), her("same lol")], "upload:1");
    expect(res.droppedRows).toHaveLength(1);
    expect(threadMessages(db, t).map((m) => m.text)).toEqual(["so what are you up to tonight", "Dinner with friends, you?", "same lol"]);
  });
});

describe("recordReportedSent", () => {
  it("does not duplicate what is already my latest message", () => {
    const db = openDb(":memory:");
    const { contact, thread: t } = thread(db, "Lina", [["her", "hey"], ["me", "How was your day"]]);
    recordReportedSent(db, contact, ["How was your day"]);
    expect(threadMessages(db, t)).toHaveLength(2);
    recordReportedSent(db, contact, ["Want to grab coffee tomorrow?"]);
    expect(threadMessages(db, t).at(-1)).toMatchObject({ text: "Want to grab coffee tomorrow?", reported: true });
  });
});

describe("resolveContact on common phrases", () => {
  it("a phrase shared by several chats does not pick anyone; the header name does", () => {
    const db = openDb(":memory:");
    thread(db, "Lina", [["me", "How was your day"]]);
    const olivia = thread(db, "Olivia", [["me", "How was your day"]]);
    const msgs = [{ sender: "me" as const, text: "How was your day" }, { sender: "her" as const, text: "i caught a cold" }];
    const ask = resolveContact(db, { app: "instagram", header_name: "Tran Thi B...", messages: msgs });
    expect(ask.kind).toBe("ask");
    setSetting(db, "current_contact_id", String(olivia.contact));
    const again = resolveContact(db, { app: "instagram", header_name: "Tran Thi B...", messages: msgs });
    expect(again.kind === "ask" && again.candidates[0]!.id).toBe(olivia.contact);
    db.prepare("UPDATE contacts SET aliases_json = ? WHERE id = ?").run(JSON.stringify(["Tran Thi B..."]), olivia.contact);
    expect(resolveContact(db, { app: "instagram", header_name: "Tran Thi B...", messages: msgs })).toMatchObject({ kind: "contact", contactId: olivia.contact });
  });
});

describe("small things from the same report", () => {
  it("the cut-off top of a screenshot is not reported as a conflict", () => {
    const base = [her("older stuff"), me("Which city should we see first?"), me("How was your day")];
    const r = mergeMessages(base, [her("[photo]"), me("Which city should we see first?"), me("How was your day"), her("i caught a cold")]);
    expect(r.ignored).toBe(0);
    expect(r.added).toBe(1);
  });
  it("a draft sent with bubbles reordered and one word changed counts as edited, not replaced", async () => {
    const { reconcile } = await import("../src/core/reconcile.ts");
    const db = openDb(":memory:");
    const { contact } = thread(db, "Lina", [["her", "i caught a cold"]]);
    db.prepare("INSERT INTO drafts (contact_id, bubbles_json) VALUES (?, ?)").run(
      contact, JSON.stringify(["Oh no 😢", "I was sick all last week too, still on antibiotics.", "Are u feeling any better now?"]),
    );
    const r = reconcile(db, contact, ["Oh poor 😢 Are u feeling any better now?", "I was sick all last week too, still on antibiotics."]);
    expect(r?.status).toBe("sent_edited");
  });
  it("an unrelated message later is not learned as 'wrote my own instead'", async () => {
    const { reconcile } = await import("../src/core/reconcile.ts");
    const db = openDb(":memory:");
    const { contact } = thread(db, "Lina", [["her", "maybe dinner tonight?"]]);
    db.prepare("INSERT INTO drafts (contact_id, bubbles_json) VALUES (?, ?)").run(contact, JSON.stringify(["Hey, are u still up for dinner today?"]));
    expect(reconcile(db, contact, ["How was your day"])?.status).toBe("unused");
    expect(db.prepare("SELECT COUNT(*) AS n FROM feedback").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT status FROM drafts").get()).toEqual({ status: "discarded" });
  });
});
