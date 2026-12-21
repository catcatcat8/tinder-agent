import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTelegram } from "../src/import/telegram.ts";
import { parseInstagram, fixText } from "../src/import/instagram.ts";
import { parseWhatsApp, titleFromFileName } from "../src/import/whatsapp.ts";
import { openDb } from "../src/db/db.ts";
import { storeThread, linkThread } from "../src/import/store.ts";
import type { ImportedThread } from "../src/import/types.ts";

describe("telegram", () => {
  const exportJson = {
    personal_information: { user_id: 1 },
    chats: {
      list: [
        {
          name: "Anna", type: "personal_chat", id: 42,
          messages: [
            { id: 1, type: "message", date_unixtime: "1766300000", from: "Me", from_id: "user1", text: "hi" },
            { id: 2, type: "message", date_unixtime: "1766300060", from: "Anna", from_id: "user42", text: ["hey ", { type: "bold", text: "you" }] },
            { id: 3, type: "message", date_unixtime: "1766300120", from: "Anna", from_id: "user42", text: "", photo: "photos/1.jpg" },
            { id: 4, type: "service", date_unixtime: "1766300180", actor_id: "user42", action: "phone_call", duration_seconds: 300 },
            { id: 5, type: "service", date_unixtime: "1766300200", actor_id: "user1", action: "pin_message" },
          ],
        },
        { name: "Friends", type: "private_group", id: 7, messages: [] },
      ],
    },
  };
  it("parses senders, text parts, media, calls", () => {
    const [anna, group] = parseTelegram(exportJson);
    expect(anna!.isPersonal).toBe(true);
    expect(group!.isPersonal).toBe(false);
    expect(anna!.messages.map((m) => [m.sender, m.text, m.kind])).toEqual([
      ["me", "hi", "text"],
      ["her", "hey you", "text"],
      ["her", "[photo]", "photo"],
      ["her", "[call 5 min]", "call"],
    ]);
    expect(anna!.messages[0]!.sentAt).toBe(new Date(1766300000 * 1000).toISOString());
  });
  it("single-chat export (no personal_information) uses chat id as the peer", () => {
    const [t] = parseTelegram(exportJson.chats.list[0]);
    expect(t!.messages.slice(0, 2).map((m) => m.sender)).toEqual(["me", "her"]);
  });
});

describe("instagram", () => {
  it("fixes mojibake and leaves proper text alone", () => {
    const moji = Buffer.from("привет 😊", "utf8").toString("latin1");
    expect(fixText(moji)).toBe("привет 😊");
    expect(fixText("привет")).toBe("привет");
    expect(fixText("hello")).toBe("hello");
  });
  it("parses threads, detects me, sorts chronologically", () => {
    const root = mkdtempSync(join(tmpdir(), "ig-"));
    const mk = (dir: string, data: object) => {
      mkdirSync(join(root, "your_instagram_activity/messages/inbox", dir), { recursive: true });
      writeFileSync(join(root, "your_instagram_activity/messages/inbox", dir, "message_1.json"), JSON.stringify(data));
    };
    const enc = (s: string) => Buffer.from(s, "utf8").toString("latin1");
    mk("anna_1", {
      participants: [{ name: "Anna" }, { name: "Me Name" }],
      title: "Anna",
      thread_path: "inbox/anna_1",
      messages: [
        { sender_name: "Anna", timestamp_ms: 3000, content: enc("ахах 😂") },
        { sender_name: "Me Name", timestamp_ms: 2000, photos: [{}] },
        { sender_name: "Anna", timestamp_ms: 1000, content: "Reacted ❤ to your message" },
      ],
    });
    mk("bob_2", { participants: [{ name: "Bob" }, { name: "Me Name" }], title: "Bob", thread_path: "inbox/bob_2", messages: [{ sender_name: "Bob", timestamp_ms: 1, content: "yo" }] });
    const threads = parseInstagram(root);
    const anna = threads.find((t) => t.title === "Anna")!;
    expect(anna.messages.map((m) => [m.sender, m.text, m.kind])).toEqual([
      ["her", "[Reacted ❤ to your message]", "reaction"],
      ["me", "[photo]", "photo"],
      ["her", "ахах 😂", "text"],
    ]);
  });
});

describe("whatsapp", () => {
  it("parses iOS format with multiline and attachments", () => {
    const txt = [
      "[21.12.2026, 19:04:05] Anna: Messages and calls are end-to-end encrypted.",
      "[21.12.2026, 19:05:00] Me: hi",
      "how are you",
      "[21.12.2026, 19:06:00] Anna: \u200eimage omitted",
      "[22.12.2026, 08:00:00] Anna: good morning",
    ].join("\n");
    const t = parseWhatsApp(txt, "Anna");
    expect(t.messages.map((m) => [m.sender, m.text, m.kind, m.sentAt])).toEqual([
      ["me", "hi\nhow are you", "text", "2026-12-21T19:05:00"],
      ["her", "[photo]", "photo", "2026-12-21T19:06:00"],
      ["her", "good morning", "text", "2026-12-22T08:00:00"],
    ]);
  });
  it("parses Android US format with AM/PM", () => {
    const txt = ["12/21/26, 7:04 PM - Me: hey", "12/22/26, 12:30 AM - Anna: <Media omitted>", "12/22/26, 9:00 AM - Anna: hi"].join("\n");
    const t = parseWhatsApp(txt, "Anna");
    expect(t.messages.map((m) => [m.sender, m.sentAt])).toEqual([
      ["me", "2026-12-21T19:04:00"],
      ["her", "2026-12-22T00:30:00"],
      ["her", "2026-12-22T09:00:00"],
    ]);
  });
  it("gets the title from the file name", () => {
    expect(titleFromFileName("WhatsApp Chat - Anna Smith.txt")).toBe("Anna Smith");
    expect(titleFromFileName("WhatsApp Chat with Anna.txt")).toBe("Anna");
  });
});

describe("store", () => {
  const thread = (msgs: number, platform: ImportedThread["platform"] = "telegram", id = "42"): ImportedThread => ({
    platform, externalId: id, title: "Anna", isPersonal: true,
    messages: Array.from({ length: msgs }, (_, i) => ({ externalId: String(i), sender: i % 2 ? "her" : "me", text: `m${i}`, kind: "text", sentAt: `2026-12-2${i % 9}T00:00:00.000Z` })),
  });
  it("re-import is idempotent and a newer export appends only new messages", () => {
    const db = openDb(":memory:");
    const a = storeThread(db, thread(3), { importId: 1 });
    expect(a).toMatchObject({ added: 3, newContact: true });
    expect(storeThread(db, thread(3), { importId: 2 })).toMatchObject({ added: 0, skipped: 3, contactId: a.contactId });
    expect(storeThread(db, thread(5), { importId: 3 })).toMatchObject({ added: 2 });
    const seqs = db.prepare("SELECT seq, text FROM messages ORDER BY seq").all().map((r: any) => r.text);
    expect(seqs).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  });
  it("links threads across platforms into one contact", () => {
    const db = openDb(":memory:");
    const tg = storeThread(db, thread(2, "telegram"), { importId: 1 });
    const ig = storeThread(db, thread(2, "instagram", "inbox/anna"), { importId: 1 });
    expect(ig.contactId).not.toBe(tg.contactId);
    linkThread(db, ig.threadId, tg.contactId);
    expect((db.prepare("SELECT COUNT(*) n FROM contacts").get() as any).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM threads WHERE contact_id = ?").get(tg.contactId) as any).n).toBe(2);
  });
});
