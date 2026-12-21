import { describe, it, expect } from "vitest";
import { preprocessCopy, parseCopyTime, assembleCopy, expandRuns } from "../src/import/instagram-copy.ts";
import { parseTgDate } from "../src/import/telegram-html.ts";

const exportDate = new Date(2026, 11, 21, 19, 0); // Mon 21 Dec 2026, local

describe("instagram copy", () => {
  it("parses time separators and rejects bare times without AM/PM", () => {
    expect(parseCopyTime("Nov 6, 2026, 7:28 PM", exportDate)).toBe("2026-11-06T19:28:00");
    expect(parseCopyTime("Sun 3:55\u202fPM", exportDate)).toBe("2026-12-20T15:55:00");
    expect(parseCopyTime("Mon 9:00 AM", exportDate)).toBe("2026-12-14T09:00:00"); // same weekday = a week ago
    expect(parseCopyTime("1:17 PM", exportDate)).toBe("2026-12-21T13:17:00");
    expect(parseCopyTime("12:05 AM", exportDate)).toBe("2026-12-21T00:05:00");
    expect(parseCopyTime("15:00", exportDate)).toBeUndefined();
    expect(parseCopyTime("0:13", exportDate)).toBeUndefined();
  });

  it("strips headers and removes blocks copied twice", () => {
    const header = ["Anna", "anna_1 · Instagram", "View profile"];
    const a = ["Sun 3:55 PM", "hi", "Hello there, how was your day?", "Pretty good, I went to the beach", "nice"];
    const b = ["Hello there, how was your day?", "Pretty good, I went to the beach", "nice", "new message after the overlap"];
    const f = preprocessCopy([...header, ...a, ...header, ...b].join("\n"), exportDate);
    expect(f.herName).toBe("Anna");
    expect(f.handle).toBe("anna_1");
    expect(f.lines).toEqual([...a, "new message after the overlap"]);
    expect(f.times.get(0)).toBe("2026-12-20T15:55:00");
  });

  it("keeps short repeats (single emoji, 'haha') that are not copy overlap", () => {
    const f = preprocessCopy(["Anna", "anna_1 · Instagram", "View profile", "haha", "❤️", "haha", "❤️"].join("\n"), exportDate);
    expect(f.lines).toEqual(["haha", "❤️", "haha", "❤️"]);
  });

  it("assembles messages with quotes, reactions and view-once photos", () => {
    const f = preprocessCopy(
      ["Anna", "anna_1 · Instagram", "View profile", "Sun 3:55 PM", "where are you", "❤️", "You replied to Anna", "where are you",
        "in Saigon", "This photo can only be replayed once. Use the mobile app to view."].join("\n"),
      exportDate,
    );
    const labels = expandRuns(
      [
        { from: 0, to: 0, label: "time" },
        { from: 1, to: 1, label: "her" },
        { from: 2, to: 2, label: "reaction" },
        { from: 3, to: 3, label: "marker" },
        { from: 4, to: 4, label: "quote" },
        { from: 5, to: 5, label: "me" },
        { from: 6, to: 6, label: "her" },
      ],
      f.lines.length,
    );
    const t = assembleCopy(f, labels);
    expect(t.messages.map((m) => [m.sender, m.text, m.kind])).toEqual([
      ["her", "where are you [reaction ❤️]", "text"],
      ["me", '[↪ "where are you"] in Saigon', "text"],
      ["her", "[photo, view once]", "photo"],
    ]);
    expect(t.messages.every((m) => m.sentAt === "2026-12-20T15:55:00")).toBe(true);
  });

  it("rejects runs that skip or repeat lines", () => {
    expect(() => expandRuns([{ from: 0, to: 0, label: "me" }], 2)).toThrow();
    expect(() => expandRuns([{ from: 0, to: 1, label: "me" }, { from: 1, to: 1, label: "her" }], 2)).toThrow();
  });
});

describe("telegram html", () => {
  it("parses dates with offset to UTC", () => {
    expect(parseTgDate("08.11.2026 19:53:10 GMT+07:00")).toBe("2026-11-08T12:53:10.000Z");
    expect(parseTgDate("08.11.2026 19:53:10 UTC+07:00")).toBe("2026-11-08T12:53:10.000Z");
  });
});
