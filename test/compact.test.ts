import { describe, it, expect } from "vitest";
import { openDb, type DB } from "../src/db/db.ts";
import { tailStart, visible, est } from "../src/core/budget.ts";
import { buildContactBlock, buildInstructions, conversation, type Turn } from "../src/core/context.ts";
import { compactionSegment, dossierDue } from "../src/core/compact.ts";
import { uncoveredCount } from "../src/core/dossier.ts";
import { retire, saveLessons } from "../src/core/turn.ts";
import { addMemory, activeMemory } from "../src/core/memory.ts";
import { setSetting } from "../src/core/settings.ts";
import { mentioned } from "../src/core/general.ts";

function contactWithMessages(db: DB, name: string, n: number, len = 60): number {
  const c = Number(db.prepare("INSERT INTO contacts (name) VALUES (?)").run(name).lastInsertRowid);
  const t = Number(db.prepare("INSERT INTO threads (contact_id, platform) VALUES (?, 'telegram')").run(c).lastInsertRowid);
  for (let i = 0; i < n; i++) {
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source) VALUES (?, ?, ?, ?, 'import')").run(t, i, i % 2 ? "me" : "her", `m${i} ${"x".repeat(len)}`);
  }
  return c;
}

function dossier(db: DB, contactId: number, upto: number, createdAt = "2026-12-20T00:00:00.000Z"): void {
  const d = {
    summary_ru: "кратко", story_ru: "история", her: { names_used: [], age: null, from: null, lives: null, work_or_study: null, languages: [], facts: [] },
    what_she_knows_about_me: [], relationship: { how_we_met: null, stage: "chatting", met_in_person: "no", meetings: [], last_message: { date: "", from: "her", gist: "" }, momentum: "stable" },
    timeline: [], open_threads: [], her_style: "", my_style_with_her: "", dynamics: "", sensitive_topics: [], hypotheses: [], questions_for_me: [],
  };
  db.prepare("INSERT INTO dossiers (contact_id, model, upto_message_id, json, created_at) VALUES (?, 'm', ?, ?, ?)").run(contactId, upto, JSON.stringify(d), createdAt);
}

describe("budget", () => {
  it("tail keeps the newest items that fit, at least one", () => {
    expect(tailStart([5, 5, 5, 5], 10)).toBe(2);
    expect(tailStart([5, 5], 100)).toBe(0);
    expect(tailStart([5, 50], 10)).toBe(1);
    expect(tailStart([], 10)).toBe(0);
  });

  it("never hides what no summary covers", () => {
    const items = [1, 2, 3, 4, 5].map((id) => ({ id }));
    expect(visible(items, () => 10, 20, 0).shown.map((x) => x.id)).toEqual([1, 2, 3, 4, 5]);
    expect(visible(items, () => 10, 20, 2).shown.map((x) => x.id)).toEqual([3, 4, 5]);
    expect(visible(items, () => 10, 20, 5)).toMatchObject({ hidden: 3 });
  });
});

describe("her chat in the prompt", () => {
  it("shows everything until a dossier covers the old part, then only the tail", () => {
    const db = openDb(":memory:");
    const c = contactWithMessages(db, "Lina", 400);
    setSetting(db, "limit.chat_tail_tokens", "1000");
    expect(buildContactBlock(db, c)).toContain("Full chat history");
    expect(buildContactBlock(db, c)).toContain("m0 x");
    dossier(db, c, 400);
    const block = buildContactBlock(db, c);
    expect(block).toContain("earlier messages not shown here");
    expect(block).not.toContain("m0 x");
    expect(block).toContain("m399 x");
    expect(block).toContain("История по порядку");
    expect(est(block)).toBeLessThan(2500);
  });

  it("an uncovered old message stays visible even outside the tail", () => {
    const db = openDb(":memory:");
    const c = contactWithMessages(db, "Lina", 200);
    dossier(db, c, 200);
    const t = (db.prepare("SELECT id FROM threads WHERE contact_id = ?").get(c) as { id: number }).id;
    db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source) VALUES (?, 0.5, 'her', 'late screenshot of an old day', 'screenshot')").run(t);
    setSetting(db, "limit.chat_tail_tokens", "500");
    expect(buildContactBlock(db, c)).toContain("late screenshot of an old day");
    expect(uncoveredCount(db, c)).toBe(1);
  });
});

describe("discussion compaction", () => {
  const turns = (n: number): Turn[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, role: i % 2 ? "assistant" : "user", text: `t${i} ${"y".repeat(297)}` }));

  it("is not due on a small discussion", () => {
    expect(compactionSegment(turns(50), 0, 40_000, 15_000)).toBeUndefined();
  });

  it("summarizes the old part and keeps the newest verbatim", () => {
    const rows = turns(500); // ~50k tokens
    const seg = compactionSegment(rows, 0, 40_000, 15_000)!;
    expect(seg[0]!.id).toBe(1);
    const kept = rows.filter((t) => t.id > seg.at(-1)!.id).reduce((a, t) => a + est(t.text), 0);
    expect(kept).toBeGreaterThan(14_000);
    expect(kept).toBeLessThanOrEqual(15_000);
    // after it, only the summary and the uncovered turns go to the prompt
    const items = conversation(rows, { upto: seg.at(-1)!.id, text: "SUMMARY" }, 15_000, "x");
    expect(String((items[0] as { content: unknown }).content)).toContain("SUMMARY");
    expect(items.length - 2).toBe(500 - seg.length);
  });

  it("force compacts what is beyond the verbatim tail even when small", () => {
    expect(compactionSegment(turns(50), 0, 40_000, 1_000, true)!.length).toBeGreaterThan(30);
    expect(compactionSegment(turns(3), 0, 40_000, 15_000, true)).toBeUndefined();
  });
});

describe("dossier refresh is due", () => {
  it("first after enough messages, then after many new ones or a week", () => {
    const db = openDb(":memory:");
    const c = contactWithMessages(db, "Lina", 10);
    expect(dossierDue(db, c)).toBe(false);
    const c2 = contactWithMessages(db, "Olivia", 40);
    expect(dossierDue(db, c2)).toBe(true);
    const maxId = (db.prepare("SELECT MAX(id) AS m FROM messages").get() as { m: number }).m;
    dossier(db, c2, maxId, new Date().toISOString());
    expect(dossierDue(db, c2)).toBe(false);
    const t = (db.prepare("SELECT id FROM threads WHERE contact_id = ?").get(c2) as { id: number }).id;
    for (let i = 0; i < 25; i++) db.prepare("INSERT INTO messages (thread_id, seq, sender, text, source) VALUES (?, ?, 'her', 'new', 'screenshot')").run(t, 100 + i);
    expect(dossierDue(db, c2)).toBe(false);
    expect(dossierDue(db, c2, Date.now() + 8 * 86_400_000)).toBe(true);
  });
});

describe("memory and lessons", () => {
  it("retires only items of the given owners", () => {
    const db = openDb(":memory:");
    const a = contactWithMessages(db, "Lina", 1);
    const b = contactWithMessages(db, "Olivia", 1);
    const ma = addMemory(db, a, "plan", "встреча во вторник");
    const mb = addMemory(db, b, "fact", "любит суши");
    const me = addMemory(db, null, "fact", "я сейчас в отпуске");
    expect(retire(db, [a, null], [ma, mb, me, 999])).toEqual([ma, me]);
    expect(activeMemory(db, b).map((m) => m.id)).toEqual([mb]);
    expect(db.prepare("SELECT status FROM memory_items WHERE id = ?").get(ma)).toEqual({ status: "superseded" });
  });

  it("a lesson from one chat reaches the instructions of every chat", () => {
    const db = openDb(":memory:");
    const a = contactWithMessages(db, "Lina", 1);
    saveLessons(db, a, ["не писать ^^ в каждом сообщении"]);
    expect(buildInstructions(db)).toContain("не писать ^^");
  });

  it("the style digest replaces the corrections it covers", () => {
    const db = openDb(":memory:");
    saveLessons(db, null, ["старый урок"]);
    db.prepare("INSERT INTO summaries (scope, upto_id, text) VALUES ('style', 1, '- правило из сводки')").run();
    saveLessons(db, null, ["новый урок"]);
    const i = buildInstructions(db);
    expect(i).toContain("правило из сводки");
    expect(i).toContain("новый урок");
    expect(i).not.toContain("старый урок");
  });

  it("free chat pulls in people named in the message", () => {
    const db = openDb(":memory:");
    contactWithMessages(db, "Lina", 1);
    contactWithMessages(db, "Olivia", 1);
    expect(mentioned(db, "что думаешь про последнее от лины?").map((c) => c.name)).toEqual(["Lina"]);
    expect(mentioned(db, "как дела вообще")).toEqual([]);
  });
});
