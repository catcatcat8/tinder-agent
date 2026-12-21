/**
 * The Telegram bot: answers only the owner in a private chat. Built by createBot() so a test
 * harness can drive it with fake updates; src/bot/main.ts starts it with long polling.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot, InlineKeyboard, type BotConfig, type Context } from "grammy";
import { dataDir } from "../config/paths.ts";
import type { DB } from "../db/db.ts";
import { createUpload, prepareUpload, processUpload, undoLastUpload, getUpload, type UploadOutcome } from "../core/upload.ts";
import { runTurn, saveAssistantTurn, DEFAULT_TURN_MODEL } from "../core/turn.ts";
import { runGeneral, saveGeneralAssistantTurn } from "../core/general.ts";
import { currentContactId, getSetting, setSetting } from "../core/settings.ts";
import { searchByName, getContact, listContacts, createContact, addAlias, type Contact } from "../core/contacts.ts";
import { activeMemory, addMemory, supersede } from "../core/memory.ts";
import { maintain } from "../core/compact.ts";
import { buildContactBlock, buildInstructions, discussion } from "../core/context.ts";
import { est } from "../core/budget.ts";
import { loadCredentials } from "../auth/openai-oauth.ts";
import { explainLlmError } from "../llm/structured.ts";
import { renderTurn, chunks, esc, type Header } from "./render.ts";
import { latestDossier } from "../core/dossier.ts";

export interface BotOptions {
  token: string;
  owner: number;
  db: DB;
  botConfig?: BotConfig<Context>;
  /** Save a Telegram file to dest. Default: download it from Telegram. */
  download?: (bot: Bot, fileId: string, dest: string) => Promise<void>;
  /** Album debounce, ms. */
  batchMs?: number;
  /** Background upkeep after replies (compaction, dossier refresh). Default on. */
  maintenance?: boolean;
}

export const HELP = `Присылай скриншоты переписки или анкеты, можно альбомом. Я пойму, с кем это, сохраню новые сообщения и предложу ответ.
Обычный текст — разговор про текущую собеседницу (её имя в заголовке моих ответов). Reply на моё сообщение — продолжение того разговора.
Если отправил что-то — просто скажи («отправил второй вариант») или пришли следующий скриншот.
Имена можно писать как угодно: «оливия», «Olivia», «оливию».

/c имя — переключиться (без имени — список)
/free — просто поговорить, не про конкретную переписку
/list — все собеседницы
/memory [имя] — что я о ней знаю (/memory me — про тебя)
/remember текст — запомнить факт про текущую собеседницу (/remember me текст — про тебя)
/forget N — убрать запись №N из памяти (номера в /memory)
/compact — сжать и обновить контекст сейчас (обычно делаю сам)
/new имя — завести новую вручную
/alias имя — добавить другое имя текущей
/undo — откатить последнюю загрузку скриншотов
/model [slug] — модель для ответов
/status — вход, модель, расход`;

export const COMMANDS = [
  { command: "list", description: "Все собеседницы" },
  { command: "c", description: "Переключиться: /c имя" },
  { command: "free", description: "Просто поговорить" },
  { command: "memory", description: "Что я о ней знаю" },
  { command: "remember", description: "Запомнить факт" },
  { command: "forget", description: "Убрать запись из памяти: /forget N" },
  { command: "undo", description: "Откатить последнюю загрузку" },
  { command: "status", description: "Вход, модель, расход" },
  { command: "help", description: "Как пользоваться" },
];

const GENERAL = { icon: "💭", name: "Просто болтаем" };

export function createBot(o: BotOptions): { bot: Bot; idle: () => Promise<void> } {
  const { db, owner, token } = o;
  const bot = new Bot(token, o.botConfig);
  const screensDir = join(dataDir, "screens");

  // ---------- access ----------
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== owner || (ctx.chat && ctx.chat.type !== "private")) return; // silently ignore everyone else
    await next();
  });

  // ---------- serial queue: one job at a time, in order ----------
  let chain: Promise<unknown> = Promise.resolve();
  function enqueue(fn: () => Promise<void>): void {
    chain = chain.then(fn).catch((e) => console.error("job failed:", (e as Error).message));
  }

  // ---------- background upkeep: one run at a time, outside the reply queue ----------
  let upkeep: Promise<unknown> = Promise.resolve();
  const wanted = new Set<number | null>();
  function scheduleMaintenance(contactId: number | null): void {
    if (o.maintenance === false) return;
    if (wanted.has(contactId)) return;
    wanted.add(contactId);
    upkeep = upkeep
      .then(async () => {
        wanted.delete(contactId);
        const done = await maintain(db, contactId);
        if (done.length) console.log(`upkeep ${contactId ?? "general"}: ${done.join("; ")}`);
      })
      .catch((e) => console.error("upkeep failed:", (e as Error).message));
  }

  async function withTyping<T>(chatId: number, fn: () => Promise<T>): Promise<T> {
    const tick = () => bot.api.sendChatAction(chatId, "typing").catch(() => {});
    void tick();
    const timer = setInterval(tick, 4500);
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  async function sendHtml(chatId: number, html: string, extra: { reply_markup?: InlineKeyboard; reply_to?: number } = {}): Promise<number | undefined> {
    let first: number | undefined;
    const parts = chunks(html);
    for (const [i, part] of parts.entries()) {
      const m = await bot.api.sendMessage(chatId, part, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(i === parts.length - 1 && extra.reply_markup ? { reply_markup: extra.reply_markup } : {}),
        ...(i === 0 && extra.reply_to ? { reply_parameters: { message_id: extra.reply_to, allow_sending_without_reply: true } } : {}),
      });
      first ??= m.message_id;
    }
    return first;
  }

  const download =
    o.download ??
    (async (b: Bot, fileId: string, dest: string) => {
      const f = await b.api.getFile(fileId);
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      writeFileSync(dest, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
    });

  // ---------- screenshots: collect an album (or several quick photos) into one upload ----------
  interface PendingBatch { items: { fileId: string; msgId: number; ext: string }[]; caption?: string; timer?: NodeJS.Timeout; chatId: number }
  let batch: PendingBatch | undefined;

  function flushBatch(): void {
    const b = batch;
    batch = undefined;
    if (!b) return;
    clearTimeout(b.timer);
    enqueue(() => handleBatch(b));
  }

  function addToBatch(ctx: Context, fileId: string, ext: string): void {
    const chatId = ctx.chat!.id;
    batch ??= { items: [], chatId };
    batch.items.push({ fileId, msgId: ctx.msg!.message_id, ext });
    if (ctx.msg?.caption) batch.caption = [batch.caption, ctx.msg.caption].filter(Boolean).join("\n");
    clearTimeout(batch.timer);
    batch.timer = setTimeout(flushBatch, o.batchMs ?? 2000);
  }

  bot.on("message:photo", (ctx) => {
    const biggest = ctx.msg.photo.at(-1)!;
    addToBatch(ctx, biggest.file_id, "jpg");
  });

  bot.on("message:document", (ctx) => {
    const d = ctx.msg.document;
    if (!d.mime_type?.startsWith("image/")) return ctx.reply("Пришли картинку (скриншот), другие файлы я не читаю.");
    addToBatch(ctx, d.file_id, d.mime_type === "image/png" ? "png" : "jpg");
  });

  // Bots get voice as an audio file only (no transcript), and ChatGPT-plan calls take no audio.
  bot.on(["message:voice", "message:audio", "message:video_note"], (ctx) =>
    ctx.reply("🎙 Голосовые я не понимаю. Нажми микрофон на клавиатуре (не кнопку голосового) и надиктуй: телефон сам превратит речь в текст."),
  );

  async function handleBatch(b: PendingBatch): Promise<void> {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const dir = join(screensDir, day);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stamp = Date.now();
      const files: string[] = [];
      for (const [i, it] of b.items.entries()) {
        const p = join(dir, `${stamp}-${i}.${it.ext}`);
        await download(bot, it.fileId, p);
        files.push(p);
      }
      const uploadId = createUpload(db, files, b.items.map((x) => x.msgId), b.caption);
      await withTyping(b.chatId, async () => {
        const ids = await prepareUpload(db, uploadId);
        for (const id of ids) await deliver(b.chatId, await processUpload(db, id), b.items[0]?.msgId);
      });
    } catch (e) {
      await sendHtml(b.chatId, `❌ ${esc(explainLlmError(e))}`);
    }
  }

  async function deliver(chatId: number, out: UploadOutcome, replyTo?: number): Promise<void> {
    if (out.kind === "nothing") {
      await sendHtml(chatId, esc(out.note), { reply_to: replyTo });
      return;
    }
    if (out.kind === "ask") {
      const kb = new InlineKeyboard();
      for (const c of out.candidates) kb.text(c.name, `pick:${out.uploadId}:${c.id}`).row();
      kb.text(out.name ? `🆕 Новая: ${out.name}` : "🆕 Новая", `pick:${out.uploadId}:new`);
      await sendHtml(chatId, `🤔 Чья это переписка${out.name ? ` («${esc(out.name)}»)` : ""}? <i>${esc(out.reason)}</i>`, { reply_markup: kb, reply_to: replyTo });
      return;
    }
    const c = getContact(db, out.contactId)!;
    await sendTurn(chatId, out.contactId, { name: c.name, app: out.app, isNew: out.isNewContact, added: out.added, lastIncoming: out.lastIncoming, notes: out.notes }, out.turn, replyTo);
  }

  async function sendTurn(chatId: number, contactId: number, h: Header, turn: Awaited<ReturnType<typeof runTurn>>, replyTo?: number): Promise<void> {
    const { html, plain } = renderTurn(h, turn.result);
    const msgId = await sendHtml(chatId, html, { reply_to: replyTo });
    saveAssistantTurn(db, contactId, plain, msgId, turn.model, turn.draftIds);
    scheduleMaintenance(contactId);
  }

  function switchTo(c: Contact): string {
    setSetting(db, "current_contact_id", String(c.id));
    return `Теперь говорим про <b>${esc(c.name)}</b>.`;
  }

  function goGeneral(): string {
    setSetting(db, "current_contact_id", null);
    return "💭 Просто болтаем: спрашивай что угодно. Чтобы обсудить конкретную переписку, напиши /c имя или пришли скрин.";
  }

  function contactKeyboard(contacts: Contact[], withGeneral: boolean): InlineKeyboard {
    const cur = currentContactId(db);
    const kb = new InlineKeyboard();
    contacts.forEach((c) => kb.text(`${c.id === cur ? "▶️ " : ""}${c.name}`, `sw:${c.id}`).row());
    if (withGeneral) kb.text(`${cur ? "" : "▶️ "}💭 Просто поговорить`, "sw:0");
    return kb;
  }

  bot.callbackQuery(/^pick:(\d+):(\w+)$/, async (ctx) => {
    const uploadId = Number(ctx.match[1]);
    const choice = ctx.match[2]!;
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup().catch(() => {});
    const u = getUpload(db, uploadId);
    if (!u || u.status !== "awaiting_contact") return;
    const chatId = ctx.chat!.id;
    if (choice === "new") {
      const ex = u.extraction_json ? (JSON.parse(u.extraction_json) as { screenshots: { header_name: string | null }[] }) : undefined;
      const name = ex?.screenshots.find((s) => s.header_name)?.header_name;
      if (!name) {
        setSetting(db, "pending_name_upload", String(uploadId));
        await ctx.reply("Как её зовут? Напиши имя одним сообщением.");
        return;
      }
      enqueue(async () => {
        try {
          await withTyping(chatId, async () => deliver(chatId, await processUpload(db, uploadId, { newName: name })));
        } catch (e) {
          await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
        }
      });
      return;
    }
    enqueue(async () => {
      try {
        await withTyping(chatId, async () => deliver(chatId, await processUpload(db, uploadId, { contactId: Number(choice) })));
      } catch (e) {
        await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
      }
    });
  });

  bot.callbackQuery(/^sw:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = Number(ctx.match[1]);
    if (id === 0) return ctx.editMessageText(goGeneral());
    const c = getContact(db, id);
    if (!c) return;
    await ctx.editMessageText(switchTo(c), { parse_mode: "HTML" });
  });

  bot.callbackQuery(/^mem:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup().catch(() => {});
    const c = getContact(db, Number(ctx.match[1]));
    if (c) await showMemory(ctx.chat!.id, c);
  });

  // ---------- commands ----------
  bot.command(["start", "help"], (ctx) => ctx.reply(HELP));

  bot.command("list", async (ctx) => {
    const rows = db.prepare(
      `SELECT c.id, c.name, c.last_activity_at AS last, GROUP_CONCAT(DISTINCT t.platform) AS apps,
              (SELECT COUNT(*) FROM messages m JOIN threads th ON th.id = m.thread_id WHERE th.contact_id = c.id) AS n
         FROM contacts c LEFT JOIN threads t ON t.contact_id = c.id WHERE c.status != 'archived'
        GROUP BY c.id ORDER BY COALESCE(c.last_activity_at, c.created_at) DESC`,
    ).all() as { id: number; name: string; last: string | null; apps: string | null; n: number }[];
    const cur = currentContactId(db);
    await ctx.reply(
      rows.map((r) => `${r.id === cur ? "▶️" : "•"} <b>${esc(r.name)}</b> · ${esc(r.apps ?? "-")} · ${r.n} сообщ. · ${r.last?.slice(0, 10) ?? "?"}`).join("\n") || "Пока никого.",
      { parse_mode: "HTML", reply_markup: contactKeyboard(listContacts(db), true) },
    );
  });

  bot.command("c", async (ctx) => {
    const q = ctx.match.trim();
    if (!q) return ctx.reply("С кем?", { reply_markup: contactKeyboard(listContacts(db), true) });
    const { sure, probable } = searchByName(db, q);
    if (sure.length === 1) return ctx.reply(switchTo(sure[0]!), { parse_mode: "HTML" });
    if (sure.length > 1) return ctx.reply("Несколько подходят:", { reply_markup: contactKeyboard(sure, false) });
    if (probable.length) {
      return ctx.reply(`Точно «${q}» не нашёл. ${probable.length === 1 ? "Может, она?" : "Может, кто-то из них?"} Или заведи новую: /new ${q}`, {
        reply_markup: contactKeyboard(probable, false),
      });
    }
    return ctx.reply(`Не нашёл «${q}». Выбери или заведи новую: /new ${q}`, { reply_markup: contactKeyboard(listContacts(db), true) });
  });

  bot.command("free", (ctx) => ctx.reply(goGeneral()));

  bot.command("new", async (ctx) => {
    const name = ctx.match.trim();
    if (!name) return ctx.reply("Напиши: /new имя");
    const id = createContact(db, name);
    setSetting(db, "current_contact_id", String(id));
    return ctx.reply(`🆕 <b>${esc(name)}</b>. Присылай скриншоты или рассказывай.`, { parse_mode: "HTML" });
  });

  bot.command("alias", async (ctx) => {
    const cid = currentContactId(db);
    const alias = ctx.match.trim();
    if (!cid || !alias) return ctx.reply("Напиши: /alias другое имя (для текущей собеседницы)");
    addAlias(db, cid, alias);
    return ctx.reply(`Ок, «${alias}» = ${getContact(db, cid)?.name}.`);
  });

  function memoryLines(items: ReturnType<typeof activeMemory>): string {
    return items.map((m) => `<b>${m.id}</b>. [${m.kind}${m.source === "user" ? ", с твоих слов" : ""}] ${esc(m.text)}`).join("\n");
  }

  async function showMemory(chatId: number, c: Contact | null): Promise<void> {
    const items = activeMemory(db, c?.id ?? null);
    const summary = c ? latestDossier(db, c.id)?.d.summary_ru ?? "" : "";
    const html = [
      `🧠 <b>${esc(c?.name ?? "Про тебя")}</b>`,
      summary ? `\n<i>${esc(summary)}</i>` : "",
      items.length ? `\n${memoryLines(items)}\n\n<i>Убрать запись: /forget номер</i>` : "\nОтдельных записей пока нет.",
    ].join("\n");
    await sendHtml(chatId, html);
  }

  bot.command("memory", async (ctx) => {
    const q = ctx.match.trim();
    if (q === "me" || q === "я") return showMemory(ctx.chat.id, null);
    if (!q) {
      const c = getContact(db, currentContactId(db) ?? -1);
      if (!c) return ctx.reply("Про кого? /memory имя");
      return showMemory(ctx.chat.id, c);
    }
    const { sure, probable } = searchByName(db, q);
    if (sure.length === 1) return showMemory(ctx.chat.id, sure[0]!);
    const options = sure.length ? sure : probable;
    if (!options.length) return ctx.reply(`Не нашёл «${q}». /list — все собеседницы.`);
    const kb = new InlineKeyboard();
    options.forEach((c) => kb.text(c.name, `mem:${c.id}`).row());
    return ctx.reply(sure.length ? "Про кого из них?" : `Точно «${q}» не нашёл. Про неё?`, { reply_markup: kb });
  });

  bot.command("remember", async (ctx) => {
    let text = ctx.match.trim();
    let cid: number | null | undefined = currentContactId(db);
    if (text.startsWith("me ")) {
      cid = null;
      text = text.slice(3).trim();
    }
    if (!text) return ctx.reply("Напиши: /remember текст (или /remember me текст — про тебя)");
    if (cid === undefined) return ctx.reply("Сейчас не выбрана собеседница. /c имя, или /remember me текст — про тебя.");
    addMemory(db, cid, "fact", text, "user");
    return ctx.reply(`🧠 Запомнил${cid === null ? " про тебя" : ` про ${getContact(db, cid)?.name}`}.`);
  });

  bot.command("forget", async (ctx) => {
    const id = Number(ctx.match.trim().replace(/^[#№]/, ""));
    const row = Number.isInteger(id) && id > 0
      ? (db.prepare("SELECT id, contact_id, text FROM memory_items WHERE id = ? AND status = 'active'").get(id) as { id: number; contact_id: number | null; text: string } | undefined)
      : undefined;
    if (!row) return ctx.reply("Напиши: /forget номер (номера видны в /memory). Такой активной записи нет.");
    supersede(db, row.id);
    const who = row.contact_id === null ? "про тебя" : `про ${getContact(db, row.contact_id)?.name}`;
    return ctx.reply(`🗑 Убрал из памяти ${who}: «${row.text.slice(0, 120)}». В базе она осталась с пометкой «устарело».`);
  });

  bot.command("compact", (ctx) => {
    const chatId = ctx.chat.id;
    const cid = currentContactId(db) ?? null;
    enqueue(async () => {
      try {
        const done = await withTyping(chatId, () => maintain(db, cid, true));
        await sendHtml(chatId, done.length ? `🗜 ${esc(done.join("; "))}.` : "🗜 Нечего сжимать: всё и так помещается целиком.");
      } catch (e) {
        await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
      }
    });
  });

  bot.command("undo", async (ctx) => {
    const r = undoLastUpload(db);
    return ctx.reply(r ? `↩️ Откатил последнюю загрузку (${r.contactName}): убрал ${r.removed} сообщ.` : "Нечего откатывать.");
  });

  bot.command("model", async (ctx) => {
    const slug = ctx.match.trim();
    if (slug) {
      setSetting(db, "turn_model", slug);
      return ctx.reply(`Модель для ответов: ${slug}`);
    }
    return ctx.reply(`Сейчас: ${getSetting(db, "turn_model") ?? DEFAULT_TURN_MODEL}\nНапример: /model gpt-6.3-astra · /model gpt-6.2-sol`);
  });

  /** Rough size of the next request for the current contact. */
  function contextSize(): string {
    const cid = currentContactId(db);
    if (!cid || !getContact(db, cid)) return "";
    const base = est(buildInstructions(db));
    const chat = est(buildContactBlock(db, cid));
    const disc = discussion(db, cid).reduce((a, x) => a + est(String((x as { content: unknown }).content)), 0);
    return `Контекст одного запроса сейчас: ~${Math.round((base + chat + disc) / 1000)}k токенов (база ${Math.round(base / 1000)}k, она ${Math.round(chat / 1000)}k, обсуждение ${Math.round(disc / 1000)}k)`;
  }

  bot.command("status", async (ctx) => {
    const creds = await loadCredentials();
    const mins = creds ? Math.round((creds.expires_at - Date.now()) / 60_000) : 0;
    const usage = db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(in_tok), 0) AS i, COALESCE(SUM(out_tok), 0) AS o, SUM(status = 'error') AS err
         FROM llm_calls WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours')`,
    ).get() as { n: number; i: number; o: number; err: number };
    return ctx.reply(
      [
        `ChatGPT: ${creds ? `вход есть (${creds.email ?? "?"}), токен ещё ~${mins} мин, обновится сам` : "нет входа — npm run auth:openai -- login"}`,
        `Модель ответов: ${getSetting(db, "turn_model") ?? DEFAULT_TURN_MODEL}`,
        `За 5 часов: ${usage.n} запросов, ${Math.round(usage.i / 1000)}k токенов на вход, ${Math.round(usage.o / 1000)}k на выход${usage.err ? `, ошибок: ${usage.err}` : ""}`,
        `Сейчас: ${getContact(db, currentContactId(db) ?? -1)?.name ?? "просто болтаем (/free)"}`,
        contextSize(),
      ].filter(Boolean).join("\n"),
    );
  });

  // ---------- plain text: about the current contact, or a general chat ----------
  bot.on("message:text", (ctx) => {
    if (ctx.msg.text.startsWith("/")) return ctx.reply("Не знаю такую команду. /help");
    flushBatch(); // screenshots sent just before this text are processed first
    const text = ctx.msg.text;
    const replyTo = ctx.msg.reply_to_message?.message_id;
    const chatId = ctx.chat.id;
    const msgId = ctx.msg.message_id;
    enqueue(async () => {
      // Waiting for the name of a new contact?
      const pendingName = getSetting(db, "pending_name_upload");
      if (pendingName) {
        setSetting(db, "pending_name_upload", null);
        try {
          await withTyping(chatId, async () => deliver(chatId, await processUpload(db, Number(pendingName), { newName: text.trim() })));
        } catch (e) {
          await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
        }
        return;
      }
      // A reply to one of my messages continues that conversation.
      let contactId: number | undefined;
      let general = false;
      if (replyTo) {
        const t = db.prepare("SELECT contact_id FROM turns WHERE tg_message_id = ?").get(replyTo) as { contact_id: number } | undefined;
        contactId = t?.contact_id;
        if (!t) general = db.prepare("SELECT 1 FROM general_turns WHERE tg_message_id = ?").get(replyTo) !== undefined;
      }
      if (!general) contactId ??= currentContactId(db);
      const c = !general && contactId ? getContact(db, contactId) : undefined;
      try {
        if (!c) {
          const g = await withTyping(chatId, () => runGeneral(db, text));
          const { html, plain } = renderTurn(GENERAL, g.result);
          const id = await sendHtml(chatId, html, { reply_to: msgId });
          saveGeneralAssistantTurn(db, plain, id, g.model);
          scheduleMaintenance(null);
          return;
        }
        if (contactId !== currentContactId(db)) setSetting(db, "current_contact_id", String(contactId));
        const turn = await withTyping(chatId, () => runTurn(db, c.id, text));
        await sendTurn(chatId, c.id, { name: c.name }, turn, msgId);
      } catch (e) {
        await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
      }
    });
  });

  bot.catch((err) => console.error("bot error:", err.message));

  return {
    bot,
    idle: async () => {
      let seen: Promise<unknown>;
      let seenUpkeep: Promise<unknown>;
      do {
        seen = chain;
        seenUpkeep = upkeep;
        await seen;
        await seenUpkeep;
      } while (seen !== chain || seenUpkeep !== upkeep);
    },
  };
}
