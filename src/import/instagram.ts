/**
 * Instagram "Download your information", JSON format.
 * Files: .../messages/inbox/<thread>/message_1.json (message_2.json, ...), messages newest first.
 * Instagram writes UTF-8 bytes as \u00XX escapes ("mojibake"); fixText() repairs that.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import type { ImportedMessage, ImportedThread, Kind } from "./types.ts";

interface IgMessage {
  sender_name: string;
  timestamp_ms: number;
  content?: string;
  photos?: unknown[];
  videos?: unknown[];
  audio_files?: unknown[];
  gifs?: unknown[];
  sticker?: unknown;
  share?: { link?: string; share_text?: string };
  call_duration?: number;
  is_unsent?: boolean;
}
interface IgFile {
  participants: { name: string }[];
  messages: IgMessage[];
  title?: string;
  thread_path?: string;
}

export function fixText(s: string): string {
  // Only re-decode if every char fits in a byte (otherwise it is already proper Unicode).
  if (![...s].every((c) => c.charCodeAt(0) < 256)) return s;
  const fixed = Buffer.from(s, "latin1").toString("utf8");
  return fixed.includes("\uFFFD") ? s : fixed;
}

/** Find thread directories (those containing message_N.json) anywhere under root. */
export function findInstagramThreads(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir);
    if (entries.some((e) => /^message_\d+\.json$/.test(e))) out.push(dir);
    for (const e of entries) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
    }
  };
  walk(root);
  return out;
}

function kindAndText(m: IgMessage): { kind: Kind; text: string } {
  const content = m.content ? fixText(m.content) : "";
  if (m.photos?.length) return { kind: "photo", text: ["[photo]", content].filter(Boolean).join(" ") };
  if (m.videos?.length) return { kind: "video", text: ["[video]", content].filter(Boolean).join(" ") };
  if (m.audio_files?.length) return { kind: "voice", text: "[voice]" };
  if (m.gifs?.length) return { kind: "gif", text: "[gif]" };
  if (m.sticker) return { kind: "sticker", text: "[sticker]" };
  if (m.share?.link) return { kind: "link", text: [content, `[shared ${m.share.link}]`].filter(Boolean).join(" ") };
  if (m.call_duration !== undefined) return { kind: "call", text: `[call ${Math.round(m.call_duration / 60)} min]` };
  if (/^(Reacted .+ to your message|Liked a message)$/.test(content)) return { kind: "reaction", text: `[${content}]` };
  return { kind: "text", text: content };
}

/**
 * @param me your Instagram display name. If omitted, the name present in the most threads is used.
 */
export function parseInstagram(root: string, me?: string): ImportedThread[] {
  const dirs = findInstagramThreads(root);
  if (!dirs.length) throw new Error("Not an Instagram export: no message_N.json found");
  const files = dirs.map((dir) => {
    const parts = readdirSync(dir)
      .filter((f) => /^message_\d+\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as IgFile);
    return { dir, parts };
  });

  let myName = me;
  if (!myName) {
    const counts = new Map<string, number>();
    for (const { parts } of files)
      for (const n of new Set(parts.flatMap((p) => p.participants.map((x) => fixText(x.name)))))
        counts.set(n, (counts.get(n) ?? 0) + 1);
    myName = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  return files.map(({ dir, parts }) => {
    const first = parts[0]!;
    const participants = first.participants.map((p) => fixText(p.name));
    const others = participants.filter((n) => n !== myName);
    const all = parts.flatMap((p) => p.messages).sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    const seen = new Map<string, number>();
    const messages: ImportedMessage[] = [];
    for (const m of all) {
      if (m.is_unsent) continue;
      const { kind, text } = kindAndText(m);
      if (!text) continue;
      const sender = fixText(m.sender_name) === myName ? "me" : "her";
      const key = `${m.timestamp_ms}:${sender}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      messages.push({ externalId: `${key}:${n}`, sender, text, kind, sentAt: new Date(m.timestamp_ms).toISOString() });
    }
    return {
      platform: "instagram" as const,
      externalId: first.thread_path ?? basename(dir),
      title: first.title ? fixText(first.title) : others.join(", ") || basename(dir),
      isPersonal: participants.length === 2,
      messages,
    };
  });
}
