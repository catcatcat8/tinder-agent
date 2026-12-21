import { describe, it, expect } from "vitest";
import { mergeMessages, mergeScreens, mergeIntoThread, threadMessages, type Msg } from "../src/core/merge.ts";
import { openDb } from "../src/db/db.ts";
import { storeThread } from "../src/import/store.ts";

const me = (text: string, extra: Partial<Msg> = {}): Msg => ({ sender: "me", text, ...extra });
const her = (text: string, extra: Partial<Msg> = {}): Msg => ({ sender: "her", text, ...extra });
const texts = (r: { items: Msg[] }) => r.items.map((m) => `${m.sender}:${m.text}`);

const base = [me("Hi there, nice to match you"), her("hii where are you from"), me("I'm from Berlin, living in Lisbon"), her("oh nice i love lisbon")];

describe("mergeMessages", () => {
  it("appends the part after the overlap", () => {
    const r = mergeMessages(base, [me("I'm from Berlin, living in Lisbon"), her("oh nice i love lisbon"), her("what do you do"), me("I work in IT")]);
    expect(r.added).toBe(2);
    expect(texts(r).slice(-2)).toEqual(["her:what do you do", "me:I work in IT"]);
  });
  it("adds nothing when everything is already there (OCR noise tolerated)", () => {
    const r = mergeMessages(base, [her("hii where are you from?"), me("Im from Berlin, living in Lisbon")]);
    expect(r.added).toBe(0);
  });
  it("prepends earlier history", () => {
    const r = mergeMessages(base, [her("you matched with me"), me("Hi there, nice to match you"), her("hii where are you from")]);
    expect(texts(r)[0]).toBe("her:you matched with me");
    expect(r.added).toBe(1);
  });
  it("no overlap: appends after a gap, and filler does not count as overlap", () => {
    const r = mergeMessages([...base, her("haha")], [her("haha"), me("so what are you doing tonight")]);
    expect(r.gap).toBe(true);
    expect(r.items.find((m) => m.isNew)?.gapBefore).toBe(true);
  });
  it("sender matters", () => {
    const r = mergeMessages(base, [her("I'm from Berlin, living in Lisbon")]);
    expect(r.matched).toBe(0);
  });
  it("completes a partial (cut-off) bubble", () => {
    const r = mergeMessages([...base, me("But I will fly to Portu", { partial: true })], [her("oh nice i love lisbon"), me("But I will fly to Portugal soon :(")]);
    expect(r.added).toBe(0);
    expect(r.items.at(-1)?.updatedText).toBe("But I will fly to Portugal soon :(");
  });
  it("merges overlapping screenshots of one album", () => {
    const s = mergeScreens([base.slice(0, 3), base.slice(2), [her("oh nice i love lisbon"), me("come visit")]]);
    expect(s.map((m) => m.text)).toEqual([...base.map((m) => m.text), "come visit"]);
  });
});

describe("mergeIntoThread", () => {
  it("writes new messages with ordered seq and leaves stored ones alone", () => {
    const db = openDb(":memory:");
    const { threadId } = storeThread(db, {
      platform: "instagram", externalId: "x", title: "Anna", isPersonal: true,
      messages: base.map((m, i) => ({ externalId: String(i), sender: m.sender as "me" | "her", text: m.text, kind: "text" })),
    }, { importId: 1 });
    const r = mergeIntoThread(db, threadId, [her("hello again"), me("Hi there, nice to match you"), her("hii where are you from")], "u1");
    expect(r.added).toBe(1);
    const r2 = mergeIntoThread(db, threadId, [her("oh nice i love lisbon"), her("when are you back")], "u2");
    expect(r2.added).toBe(1);
    expect(threadMessages(db, threadId).map((m) => m.text)).toEqual(["hello again", ...base.map((m) => m.text), "when are you back"]);
  });
});
