/**
 * Instagram chat copied as plain text from instagram.com (select all → copy).
 * Problems this solves:
 *  - no sender labels: GPT labels line ranges (me / her / time / quote / marker / ui); text is never rewritten by the model;
 *  - the same part copied several times while scrolling: repeated blocks are removed deterministically;
 *  - relative times ("Sun 3:55 PM", "1:17 PM") are resolved against the export date (file mtime).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ImportedMessage, ImportedThread, Kind } from "./types.ts";

export interface CopyFile {
  herName: string;
  handle: string;
  /** Deduplicated lines, headers removed. */
  lines: string[];
  /** Index -> ISO local time for time lines. */
  times: Map<number, string>;
}

const HANDLE = /^(\S+) · Instagram$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (n: number) => String(n).padStart(2, "0");
const localIso = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;

function to24(h: number, ampm?: string) {
  if (!ampm) return h;
  const pm = ampm.toUpperCase() === "PM";
  return pm ? (h % 12) + 12 : h % 12;
}

/** Parse an Instagram time separator line; undefined if it is not one. */
export function parseCopyTime(line: string, exportDate: Date): string | undefined {
  const s = line.replace(/[\u202f\u00a0]/g, " ").trim();
  let m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) ?([AP]M)$/.exec(s);
  if (m && MONTHS.includes(m[1]!)) {
    return localIso(new Date(+m[3]!, MONTHS.indexOf(m[1]!), +m[2]!, to24(+m[4]!, m[6]), +m[5]!));
  }
  m = /^([A-Z][a-z]{2}) (\d{1,2}):(\d{2}) ?([AP]M)$/.exec(s);
  if (m && DAYS.includes(m[1]!)) {
    const d = new Date(exportDate);
    const back = (d.getDay() - DAYS.indexOf(m[1]!) + 7) % 7 || 7; // within the last week, not today
    d.setDate(d.getDate() - back);
    d.setHours(to24(+m[2]!, m[4]), +m[3]!, 0, 0);
    return localIso(d);
  }
  // Bare times need AM/PM: "0:13" or "15:00" on its own line is a message, not a separator.
  m = /^(?:Yesterday(?: at)? )?(\d{1,2}):(\d{2}) ?([AP]M)$/.exec(s);
  if (m) {
    const d = new Date(exportDate);
    if (s.startsWith("Yesterday")) d.setDate(d.getDate() - 1);
    d.setHours(to24(+m[1]!, m[3]), +m[2]!, 0, 0);
    return localIso(d);
  }
  return undefined;
}

/** Strip headers, drop repeated blocks, find time lines. */
export function preprocessCopy(raw: string, exportDate: Date): CopyFile {
  const src = raw.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[\u202f\u00a0]/g, " ").trimEnd());
  let herName = "";
  let handle = "";
  const noHeaders: string[] = [];
  for (let i = 0; i < src.length; i++) {
    const hm = HANDLE.exec(src[i + 1] ?? "");
    if (hm && src[i + 2] === "View profile") {
      herName ||= src[i]!;
      handle ||= hm[1]!;
      i += 2;
      continue;
    }
    if (src[i]!.trim()) noHeaders.push(src[i]!);
  }

  // Remove blocks (>= 3 lines, >= 30 chars) that already appeared: copy-paste overlap.
  const out: string[] = [];
  const pos = new Map<string, number[]>();
  const push = (l: string) => {
    out.push(l);
    const a = pos.get(l) ?? [];
    a.push(out.length - 1);
    pos.set(l, a);
  };
  for (let i = 0; i < noHeaders.length; ) {
    let best = 0;
    for (const j of pos.get(noHeaders[i]!) ?? []) {
      let L = 0;
      let chars = 0;
      while (i + L < noHeaders.length && j + L < out.length && out[j + L] === noHeaders[i + L]) {
        chars += noHeaders[i + L]!.length;
        L++;
      }
      if (L >= 3 && chars >= 30 && L > best) best = L;
    }
    if (best) {
      // A time line right before a repeated block belongs to the repeat.
      if (out.length && parseCopyTime(out.at(-1)!, exportDate)) {
        const l = out.pop()!;
        pos.get(l)?.pop();
      }
      i += best;
    } else {
      push(noHeaders[i]!);
      i++;
    }
  }

  const times = new Map<number, string>();
  out.forEach((l, i) => {
    const t = parseCopyTime(l, exportDate);
    if (t) times.set(i, t);
  });
  return { herName, handle, lines: out, times };
}

export const Labels = z.object({
  runs: z.array(
    z.object({
      from: z.number().int(),
      to: z.number().int(),
      label: z.enum(["me", "her", "time", "quote", "marker", "reaction", "ui"]),
    }),
  ),
});
export type Labels = z.infer<typeof Labels>;

export const LABEL_INSTRUCTIONS = `You label lines of an Instagram direct-message chat that was copied from the website as plain text.
The copy has no sender names. "me" is the account owner (writes in English). "her" is the other person.
Return runs of consecutive lines with the same label, covering every line index exactly once, in order.
Labels:
- me / her: a message line by that person (one message per line; multi-line messages are rare).
- time: a timestamp separator line (already marked with ⏱).
- marker: UI lines about replies/stories: "You replied to X", "X replied to you", "X replied to themself", "You replied to yourself", "Replied to @X's story", "Reacted to @X's story", "Story unavailable".
- quote: the line right after a reply marker that repeats the message being replied to. After "You replied to X" the quote is HER earlier message and the next message is MINE. After "X replied to you" the quote is MY earlier message and the next message is HERS. After "X replied to themself" the quote is hers and the next message is hers.
- reaction: Instagram shows a reaction as a line with only an emoji (❤️, 😂, 😢...) right under the message it reacts to. Label such lines "reaction". A standalone emoji that is clearly its own reply in the flow is a message (me/her). Lines "Edited" and "·" are ui.
- ui: anything else that is not a message (shared post/reel captions and account names,  (place cards like "7-Eleven · 4.3★(44) · Convenience store", "Seen", "Active now").
Lines like "This photo can only be replayed once. Use the mobile app to view." are messages (a photo); decide who sent it from context.
Use language, content, question/answer flow and reply markers to decide the sender. Be careful: getting the sender wrong corrupts the history.`;

export function labelPrompt(f: CopyFile): string {
  const body = f.lines.map((l, i) => `${i}\t${f.times.has(i) ? "⏱ " : ""}${l}`).join("\n");
  return `The other person is "${f.herName}" (@${f.handle}). ${f.lines.length} lines (index<TAB>text):\n\n${body}`;
}

/** Expand runs to one label per line; throws if runs do not cover every line exactly once. */
export function expandRuns(runs: Labels["runs"], n: number): Labels["runs"][number]["label"][] {
  const out = new Array<Labels["runs"][number]["label"] | undefined>(n);
  for (const r of runs) {
    for (let i = r.from; i <= r.to; i++) {
      if (i < 0 || i >= n) throw new Error(`run index ${i} out of range`);
      if (out[i]) throw new Error(`line ${i} labelled twice`);
      out[i] = r.label;
    }
  }
  const missing = out.findIndex((x) => !x);
  if (missing >= 0 || out.length !== n) throw new Error(`line ${missing} not labelled`);
  return out as Labels["runs"][number]["label"][];
}

function kindOf(text: string): Kind {
  if (/^This photo can only be (re)?(played|viewed) once/.test(text)) return "photo";
  if (/^This video can only be (re)?(played|viewed) once/.test(text)) return "video";
  if (/^https?:\/\/\S+$/.test(text)) return "link";
  return "text";
}

/** Build the thread from preprocessed lines and per-line labels. */
export function assembleCopy(f: CopyFile, labels: ReturnType<typeof expandRuns>): ImportedThread {
  const messages: ImportedMessage[] = [];
  let time: string | undefined;
  let pendingQuote: string | undefined;
  let pendingStory: string | undefined;
  const seen = new Map<string, number>();
  f.lines.forEach((line, i) => {
    const label = labels[i]!;
    if (label === "time") {
      time = f.times.get(i) ?? time;
      return;
    }
    if (label === "ui") return;
    if (label === "marker") {
      if (/story/i.test(line)) pendingStory = line;
      return;
    }
    if (label === "quote") {
      pendingQuote = line;
      return;
    }
    if (label === "reaction") {
      const prev = messages.at(-1);
      if (prev) prev.text += ` [reaction ${line.trim()}]`;
      return;
    }
    const kind = kindOf(line);
    const prefix = [
      pendingStory ? `[${pendingStory}]` : "",
      pendingQuote ? `[↪ "${pendingQuote.slice(0, 60)}"]` : "",
    ].filter(Boolean).join(" ");
    pendingQuote = pendingStory = undefined;
    const text = kind === "photo" ? "[photo, view once]" : kind === "video" ? "[video, view once]" : line;
    const full = prefix ? `${prefix} ${text}` : text;
    const key = createHash("sha1").update(`${time ?? ""}|${label}|${full}`).digest("hex").slice(0, 12);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    messages.push({ externalId: `${key}:${n}`, sender: label, text: full, kind, sentAt: time });
  });
  return { platform: "instagram", externalId: f.handle || f.herName, title: f.herName, isPersonal: true, messages };
}
