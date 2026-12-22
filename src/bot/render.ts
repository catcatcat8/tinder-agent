/** Telegram rendering (HTML) and the plain-text copy stored as the assistant turn. */
import type { TurnResult } from "../core/turn.ts";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface Header {
  name: string;
  icon?: string;
  app?: string;
  isNew?: boolean;
  added?: number;
  lastIncoming?: string;
  notes?: string[];
}

const short = (s: string, n = 60) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export function renderTurn(h: Header, r: TurnResult): { html: string; plain: string } {
  const head = [
    `${h.icon ?? "💬"} <b>${esc(h.name)}</b>`,
    h.app ? esc(h.app) : "",
    h.isNew ? "🆕" : "",
    h.added !== undefined ? (h.added ? `+${h.added} ${h.added % 10 === 1 && h.added % 100 !== 11 ? "новое" : "новых"}${h.lastIncoming ? ` (последнее: «${esc(short(h.lastIncoming))}»)` : ""}` : "новых нет") : "",
  ].filter(Boolean).join(" · ");
  const html: string[] = [head];
  const plain: string[] = [head.replace(/<[^>]+>/g, "")];
  for (const n of h.notes ?? []) {
    // A note may bring its own icon (✍️ for what I learned); otherwise it is a warning.
    const [icon, text] = /^\p{Extended_Pictographic}/u.test(n) ? [n.split(" ")[0]!, n.slice(n.indexOf(" ") + 1)] : ["⚠️", n];
    html.push(`${icon} <i>${esc(text)}</i>`);
    plain.push(`${icon} ${text}`);
  }
  for (const t of r.incoming_translation) {
    html.push(`🌐 «${esc(short(t.text, 80))}» → <i>${esc(t.ru)}</i>`);
    plain.push(`🌐 «${t.text}» → ${t.ru}`);
  }
  if (r.reply.trim()) {
    html.push("", esc(r.reply.trim()));
    plain.push("", r.reply.trim());
  }
  r.drafts.forEach((d, i) => {
    if (!d.bubbles.length) return;
    html.push("");
    plain.push("");
    if (d.label || r.drafts.length > 1) {
      html.push(`<b>${esc(d.label ?? `Вариант ${i + 1}`)}</b>`);
      plain.push(`[${d.label ?? `Вариант ${i + 1}`}]`);
    }
    // Translation under each bubble; if the model returned a different count, all of it after the last one.
    const perBubble = d.translation_ru.length === d.bubbles.length;
    d.bubbles.forEach((b, j) => {
      html.push(`<code>${esc(b)}</code>`);
      plain.push(b);
      if (perBubble && d.translation_ru[j]) {
        html.push(`↳ <i>${esc(d.translation_ru[j]!)}</i>`);
        plain.push(`↳ ${d.translation_ru[j]}`);
      }
    });
    if (!perBubble && d.translation_ru.length) {
      html.push(`↳ <i>${esc(d.translation_ru.join(" / "))}</i>`);
      plain.push(`↳ ${d.translation_ru.join(" / ")}`);
    }
  });
  if (r.memory_updates.length) {
    html.push("", `<i>🧠 запомнил: ${esc(r.memory_updates.map((m) => short(m.text, 50)).join("; "))}</i>`);
    plain.push("", `🧠 запомнил: ${r.memory_updates.map((m) => m.text).join("; ")}`);
  }
  if (r.lessons.length) {
    html.push(`<i>📏 учту во всех чатах: ${esc(r.lessons.map((l) => short(l, 70)).join("; "))}</i>`);
    plain.push(`📏 учту во всех чатах: ${r.lessons.join("; ")}`);
  }
  if (r.obsolete_memory.length) {
    html.push(`<i>🗂 устарело: ${r.obsolete_memory.length} ${plural(r.obsolete_memory.length, "запись", "записи", "записей")} (/memory)</i>`);
  }
  return { html: html.join("\n"), plain: plain.join("\n") };
}

/** Split long HTML into Telegram-sized chunks on line boundaries. */
export function chunks(html: string, max = 3900): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of html.split("\n")) {
    if (cur.length + line.length + 1 > max && cur) {
      out.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + (line.length > max ? line.slice(0, max) : line);
  }
  if (cur) out.push(cur);
  return out;
}

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
}
