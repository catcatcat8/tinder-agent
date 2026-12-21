/**
 * Drives the real bot (createBot) without Telegram: fake updates in, Bot API calls captured.
 * Lets a QA script type messages, send screenshots, press inline buttons and check every
 * outgoing message against Telegram's HTML and size rules. LLM calls are real.
 */
import { copyFileSync } from "node:fs";
import type { Bot } from "grammy";
import type { DB } from "../../src/db/db.ts";
import { createBot } from "../../src/bot/app.ts";

export interface Out {
  id: number;
  kind: "message" | "edit";
  text: string;
  html: boolean;
  buttons: { text: string; data: string }[][];
  replyTo?: number;
}

const ALLOWED = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "code", "pre", "a", "blockquote", "tg-spoiler", "span"]);

/** Problems Telegram would reject or show wrongly. */
export function checkMessage(o: Out): string[] {
  const issues: string[] = [];
  if (o.text.length > 4096) issues.push(`too long: ${o.text.length} chars`);
  if (!o.text.trim()) issues.push("empty text");
  if (o.html) {
    const stack: string[] = [];
    const re = /<(\/?)([a-z-]+)[^>]*>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(o.text))) {
      const [, close, tag] = m;
      if (!ALLOWED.has(tag!)) issues.push(`tag <${tag}> not supported`);
      else if (close) {
        if (stack.pop() !== tag) issues.push(`unbalanced </${tag}>`);
      } else stack.push(tag!);
    }
    if (stack.length) issues.push(`unclosed: ${stack.join(",")}`);
    const bare = o.text.replace(re, "");
    if (/</.test(bare)) issues.push("raw < in text");
    if (/&(?!(amp|lt|gt|quot|#\d+);)/.test(bare)) issues.push("raw & in text");
  }
  for (const row of o.buttons) for (const b of row) if (Buffer.byteLength(b.data) > 64) issues.push(`callback_data over 64 bytes: ${b.data}`);
  return issues;
}

export class BotHarness {
  readonly bot: Bot;
  readonly idle: () => Promise<void>;
  readonly outs: Out[] = [];
  private cursor = 0;
  private nextBotMsg = 5000;
  private nextUserMsg = 100;
  private nextUpdate = 1;
  private files = new Map<string, string>();
  private batchMs = 300;
  private readonly user = { id: 1001, is_bot: false, first_name: "Owner" };
  private readonly chat = { id: 1001, type: "private" as const, first_name: "Owner" };

  constructor(db: DB) {
    const { bot, idle } = createBot({
      token: "1:qa",
      owner: this.user.id,
      db,
      batchMs: this.batchMs,
      botConfig: {
        botInfo: {
          id: 1, is_bot: true, first_name: "Maramoyki AI", username: "wingman_qa_bot", can_join_groups: false,
          can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
        } as never,
      },
      download: async (_b, fileId, dest) => copyFileSync(this.files.get(fileId)!, dest),
    });
    this.bot = bot;
    this.idle = idle;
    bot.api.config.use(async (_prev, method, payload) => {
      const p = payload as Record<string, unknown>;
      const buttons = ((p.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).map((r) =>
        r.map((b) => ({ text: b.text, data: b.callback_data })),
      );
      if (method === "sendMessage") {
        const id = ++this.nextBotMsg;
        this.outs.push({
          id, kind: "message", text: String(p.text), html: p.parse_mode === "HTML", buttons,
          replyTo: (p.reply_parameters as { message_id?: number } | undefined)?.message_id,
        });
        return { ok: true, result: { message_id: id, date: 0, chat: this.chat, text: p.text } } as never;
      }
      if (method === "editMessageText") {
        this.outs.push({ id: Number(p.message_id), kind: "edit", text: String(p.text), html: p.parse_mode === "HTML", buttons });
        return { ok: true, result: true } as never;
      }
      if (method === "editMessageReplyMarkup") {
        const o = [...this.outs].reverse().find((x) => x.id === Number(p.message_id));
        if (o) o.buttons = buttons;
        return { ok: true, result: true } as never;
      }
      return { ok: true, result: true } as never; // sendChatAction, answerCallbackQuery, setMyCommands
    });
  }

  private base() {
    return { message_id: ++this.nextUserMsg, date: Math.floor(Date.now() / 1000), chat: this.chat, from: this.user };
  }

  /** New bot output since the last call. */
  take(): Out[] {
    const r = this.outs.slice(this.cursor);
    this.cursor = this.outs.length;
    return r;
  }

  async text(text: string, replyTo?: number): Promise<Out[]> {
    const cmd = /^\/\w+/.exec(text)?.[0];
    const message = {
      ...this.base(),
      text,
      ...(cmd ? { entities: [{ type: "bot_command", offset: 0, length: cmd.length }] } : {}),
      ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 0, chat: this.chat, from: { id: 1, is_bot: true, first_name: "Maramoyki AI" }, text: "…" } } : {}),
    };
    await this.bot.handleUpdate({ update_id: this.nextUpdate++, message } as never);
    await this.idle();
    return this.take();
  }

  /** Screenshots as one album (sent in a row, like Telegram does). */
  async photos(paths: string[], caption?: string): Promise<Out[]> {
    for (const [i, path] of paths.entries()) {
      const fileId = `file-${this.nextUpdate}-${i}`;
      this.files.set(fileId, path);
      const message = {
        ...this.base(),
        photo: [{ file_id: fileId, file_unique_id: fileId, width: 420, height: 900 }],
        ...(i === 0 && caption ? { caption } : {}),
      };
      await this.bot.handleUpdate({ update_id: this.nextUpdate++, message } as never);
    }
    await new Promise((r) => setTimeout(r, this.batchMs + 200));
    await this.idle();
    return this.take();
  }

  /** Press the inline button whose text contains `label`, on the newest message that has one. */
  async press(label: string): Promise<Out[]> {
    const msg = [...this.outs].reverse().find((o) => o.buttons.flat().some((b) => b.text.includes(label)));
    if (!msg) throw new Error(`no button "${label}"`);
    const b = msg.buttons.flat().find((x) => x.text.includes(label))!;
    const callback_query = {
      id: String(this.nextUpdate), from: this.user, chat_instance: "qa", data: b.data,
      message: { message_id: msg.id, date: 0, chat: this.chat, text: msg.text },
    };
    await this.bot.handleUpdate({ update_id: this.nextUpdate++, callback_query } as never);
    await this.idle();
    return this.take();
  }
}
