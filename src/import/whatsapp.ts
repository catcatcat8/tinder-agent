/**
 * WhatsApp "Export chat" (without media): one .txt per chat (iOS: _chat.txt inside a zip — unzip first).
 * Line formats differ by phone and locale:
 *   iOS      [21.12.2026, 19:04:05] Name: text
 *   Android  21.12.2026, 19:04 - Name: text      12/21/26, 7:04 PM - Name: text
 * Lines without a header continue the previous message.
 */
import type { ImportedMessage, ImportedThread, Kind } from "./types.ts";

const HEADER =
  /^[\u200e\u200f]*\[?(\d{1,4})[./-](\d{1,2})[./-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[\s\u202f]*([AaPp])\.?\s?[Mm]\.?)?\]?\s*(?:-\s)?\s*(.*)$/;

interface Raw { d1: number; d2: number; y: number; h: number; mi: number; s: number; ampm?: string; rest: string }

function parseLines(text: string): Raw[] {
  const out: Raw[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const m = HEADER.exec(line);
    if (m) {
      out.push({
        d1: +m[1]!, d2: +m[2]!, y: +m[3]!, h: +m[4]!, mi: +m[5]!, s: m[6] ? +m[6] : 0,
        ampm: m[7]?.toLowerCase(), rest: m[8] ?? "",
      });
    } else if (out.length) {
      out[out.length - 1]!.rest += "\n" + line;
    }
  }
  return out;
}

function classify(body: string): { kind: Kind; text: string } {
  const b = body.replace(/[\u200e\u200f]/g, "").trim();
  const attached = /^<attached: [^>]*-(PHOTO|VIDEO|AUDIO|STICKER|GIF)-[^>]*>$/i.exec(b);
  if (attached) {
    const t = attached[1]!.toLowerCase();
    const kind: Kind = t === "photo" ? "photo" : t === "video" ? "video" : t === "audio" ? "voice" : t === "sticker" ? "sticker" : "gif";
    return { kind, text: `[${kind}]` };
  }
  const omitted = /^(image|video|audio|sticker|GIF|document) omitted$/i.exec(b);
  if (omitted) {
    const t = omitted[1]!.toLowerCase();
    const kind: Kind = t === "image" ? "photo" : t === "video" ? "video" : t === "audio" ? "voice" : t === "sticker" ? "sticker" : t === "gif" ? "gif" : "other";
    return { kind, text: `[${kind}]` };
  }
  if (b === "<Media omitted>") return { kind: "other", text: "[media]" };
  if (/^https?:\/\/\S+$/.test(b)) return { kind: "link", text: b };
  return { kind: "text", text: b };
}

/** System notices that iOS attributes to a sender. */
const SKIP = /^(Messages and calls are end-to-end encrypted|This message was deleted|You deleted this message|.* changed (their|the) (phone number|security code))/;

/**
 * @param title her name (usually from the file name "WhatsApp Chat - Name").
 * @param me your name as it appears in the export; if omitted, any sender other than `title` is you.
 */
export function parseWhatsApp(text: string, title: string, me?: string): ImportedThread {
  const raws = parseLines(text);
  if (!raws.length) throw new Error("Not a WhatsApp export: no dated lines found");
  // Day-first or month-first? Decide from the whole file.
  const dayFirst = raws.some((r) => r.d1 > 12) || !raws.some((r) => r.d2 > 12);
  const yearFirst = raws.some((r) => r.d1 > 31);

  const senders = new Set<string>();
  const parsed = raws.map((r) => {
    const [day, month, year] = yearFirst ? [r.y, r.d2, r.d1] : dayFirst ? [r.d1, r.d2, r.y] : [r.d2, r.d1, r.y];
    const fullYear = year < 100 ? 2000 + year : year;
    let h = r.h;
    if (r.ampm === "p" && h < 12) h += 12;
    if (r.ampm === "a" && h === 12) h = 0;
    const pad = (n: number) => String(n).padStart(2, "0");
    const sentAt = `${fullYear}-${pad(month)}-${pad(day)}T${pad(h)}:${pad(r.mi)}:${pad(r.s)}`;
    const i = r.rest.indexOf(": ");
    const name = i > 0 ? r.rest.slice(0, i).replace(/[\u200e\u200f]/g, "").trim() : undefined;
    if (name) senders.add(name);
    return { sentAt, name, body: i > 0 ? r.rest.slice(i + 2) : r.rest };
  });

  const isHer = (name: string) => (me ? name !== me : name === title);
  const seen = new Map<string, number>();
  const messages: ImportedMessage[] = [];
  for (const p of parsed) {
    if (!p.name) continue; // system line ("Messages and calls are end-to-end encrypted", etc.)
    const { kind, text } = classify(p.body);
    if (!text || SKIP.test(text)) continue;
    const sender = isHer(p.name) ? "her" : "me";
    const key = `${p.sentAt}:${sender}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    messages.push({ externalId: `${key}:${n}`, sender, text, kind, sentAt: p.sentAt });
  }
  return {
    platform: "whatsapp",
    externalId: title,
    title,
    isPersonal: senders.size <= 2,
    messages,
  };
}

/** "WhatsApp Chat - Anna.txt" / "WhatsApp Chat with Anna.txt" -> "Anna" */
export function titleFromFileName(fileName: string): string | undefined {
  const m = /WhatsApp Chat (?:-|with)\s*(.+?)(?:\.txt|\.zip)?$/i.exec(fileName);
  return m?.[1]?.trim();
}
