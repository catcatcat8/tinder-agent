/**
 * Telegram Desktop export in HTML format (one chat): messages.html, messages2.html, ...
 * Senders come from .from_name; "joined" messages continue the previous sender (also across files).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type HTMLElement } from "node-html-parser";
import type { ImportedMessage, ImportedThread, Kind } from "./types.ts";

const clean = (s: string | undefined) => (s ?? "").replace(/\u00a0/g, " ").trim();

/** Text of an element, with <br> as newlines and entities decoded. */
function textOf(el: HTMLElement | null | undefined): string {
  if (!el) return "";
  const html = el.innerHTML.replace(/<br\s*\/?>/gi, "\n");
  return clean(parse(html).textContent).replace(/[ \t]*\n[ \t]*/g, "\n");
}

/** "08.11.2026 19:53:10 GMT+07:00" / "UTC+07:00" -> ISO UTC */
export function parseTgDate(title: string | undefined): string | undefined {
  const m = /(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?: (?:GMT|UTC)([+-]\d{2}):?(\d{2}))?/.exec(title ?? "");
  if (!m) return undefined;
  const [, d, mo, y, h, mi, s, oh = "+00", om = "00"] = m;
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${oh}:${om}`).toISOString();
}

function directChild(el: HTMLElement, cls: string): HTMLElement | undefined {
  return el.childNodes.find((n): n is HTMLElement => (n as HTMLElement).classList?.contains(cls)) as HTMLElement | undefined;
}

function media(body: HTMLElement): { kind: Kind; label: string } | undefined {
  const m = body.querySelector(".media_wrap .media");
  if (!m) return undefined;
  const title = clean(m.querySelector(".title")?.textContent);
  const status = clean(m.querySelector(".status")?.textContent);
  const has = (c: string) => m.classList.contains(c);
  if (has("media_voice_message")) return { kind: "voice", label: `[voice ${status.split(",")[0]}]` };
  if (has("media_call")) return { kind: "call", label: `[${title.toLowerCase() || "call"}${status ? ` ${status}` : ""}]` };
  if (has("media_video")) {
    if (/animation/i.test(title)) return { kind: "gif", label: "[gif]" };
    return { kind: "video", label: /video message/i.test(title) ? "[video message]" : "[video]" };
  }
  if (has("media_photo")) {
    if (/sticker/i.test(title)) return { kind: "sticker", label: `[sticker ${status.split(",")[0]}]` };
    return { kind: "photo", label: "[photo]" };
  }
  if (has("media_location") || has("media_live_location")) return { kind: "other", label: "[location]" };
  if (has("media_file")) {
    if (/\.(jpe?g|png|heic|webp)$/i.test(title)) return { kind: "photo", label: "[photo]" };
    if (/\.(mov|mp4)$/i.test(title)) return { kind: "video", label: "[video]" };
    return { kind: "other", label: `[file${title ? ` ${title}` : ""}]` };
  }
  return { kind: "other", label: `[${title || "media"}]` };
}

/**
 * @param dir folder with messages*.html
 * @param me your Telegram name; default: any sender whose name differs from the chat title is you.
 */
export function parseTelegramHtml(dir: string, me?: string): ImportedThread {
  const files = readdirSync(dir)
    .filter((f) => /^messages\d*\.html$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 1) - Number(b.match(/\d+/)?.[0] ?? 1));
  if (!files.length) throw new Error(`No messages*.html in ${dir}`);

  let title = "";
  let lastSender: string | undefined;
  const byId = new Map<string, ImportedMessage>();
  const out: ImportedMessage[] = [];

  for (const f of files) {
    const root = parse(readFileSync(join(dir, f), "utf8"));
    if (!title) title = clean(root.querySelector(".page_header .text.bold")?.textContent);
    for (const msg of root.querySelectorAll(".history > .message")) {
      if (msg.classList.contains("service")) continue;
      const id = msg.id.replace(/^message/, "");
      const body = directChild(msg, "body");
      if (!body) continue;
      const fromEl = directChild(body, "from_name");
      if (fromEl) lastSender = clean(fromEl.textContent);
      if (!lastSender) continue;
      const sender = me ? (lastSender === me ? "me" : "her") : lastSender === title ? "her" : "me";
      const sentAt = parseTgDate(directChild(body, "date")?.getAttribute("title"));

      const parts: string[] = [];
      let kind: Kind = "text";
      const replyHref = directChild(body, "reply_to")?.querySelector("a")?.getAttribute("href");
      const replyId = replyHref?.match(/go_to_message(\d+)/)?.[1];
      if (replyId) {
        const target = byId.get(replyId);
        parts.push(target ? `[↪ ${target.sender}: "${target.text.slice(0, 60).replace(/\n/g, " ")}"]` : "[↪ reply]");
      }
      let content: HTMLElement = body;
      const fwd = directChild(body, "forwarded");
      if (fwd) {
        const fwdFrom = clean(directChild(fwd, "from_name")?.childNodes[0]?.textContent);
        parts.push(`[forwarded${fwdFrom ? ` from ${fwdFrom === title ? "her" : fwdFrom === lastSender ? "me" : fwdFrom}` : ""}]`);
        content = fwd;
      }
      const md = media(content);
      if (md) {
        kind = md.kind;
        parts.push(md.label);
      }
      const text = textOf(directChild(content, "text"));
      if (text) parts.push(text);
      const reactions = body.querySelectorAll(".reactions .reaction").map((r) => {
        const emoji = clean(r.querySelector(".emoji")?.textContent);
        const who = r.querySelectorAll(".initials").map((i) => (i.getAttribute("title") === title ? "her" : "me"));
        return `${emoji} from ${who.join("+") || "?"}`;
      });
      if (reactions.length) parts.push(`[reaction: ${reactions.join(", ")}]`);
      if (!parts.length) continue;

      const m: ImportedMessage = { externalId: id, sender, text: parts.join(" "), kind, sentAt };
      byId.set(id, m);
      out.push(m);
    }
  }
  return { platform: "telegram", externalId: `html:${title}`, title, isPersonal: true, messages: out };
}
