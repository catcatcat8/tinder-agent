/**
 * Telegram bot: the only interface. Long polling, answers only TELEGRAM_OWNER_ID in a private chat.
 *   npm start
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { dataDir } from "../config/paths.ts";
import { openDb } from "../db/db.ts";
import { createUpload, prepareUpload, processUpload, undoLastUpload, getUpload, type UploadOutcome } from "../core/upload.ts";
import { runTurn, saveAssistantTurn, DEFAULT_TURN_MODEL } from "../core/turn.ts";
import { currentContactId, getSetting, setSetting } from "../core/settings.ts";
import { findByName, getContact, listContacts, createContact, addAlias } from "../core/contacts.ts";
import { activeMemory, addMemory } from "../core/memory.ts";
import { loadCredentials } from "../auth/openai-oauth.ts";
import { explainLlmError } from "../llm/structured.ts";
import { renderTurn, chunks, esc, type Header } from "./render.ts";

const token = process.env.TELEGRAM_BOT_TOKEN;
const owner = Number(process.env.TELEGRAM_OWNER_ID);
if (!token || !owner) {
  console.error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID in .env");
  process.exit(1);
}

const db = openDb();
const bot = new Bot(token);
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
  batch.timer = setTimeout(flushBatch, 2000);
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

async function download(fileId: string, dest: string): Promise<void> {
  const f = await bot.api.getFile(fileId);
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
}

async function handleBatch(b: PendingBatch): Promise<void> {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const dir = join(screensDir, day);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = Date.now();
    const files: string[] = [];
    for (const [i, it] of b.items.entries()) {
      const p = join(dir, `${stamp}-${i}.${it.ext}`);
      await download(it.fileId, p);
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
  const c = getContact(db, Number(ctx.match[1]));
  await ctx.answerCallbackQuery();
  if (!c) return;
  setSetting(db, "current_contact_id", String(c.id));
  await ctx.editMessageText(`Теперь говорим про <b>${esc(c.name)}</b>.`, { parse_mode: "HTML" });
});

// ---------- commands ----------
const HELP = `Присылай скриншоты переписки или анкеты (можно альбомом). Я пойму, с кем это, сохраню новые сообщения и предложу ответ.
Обычный текст — разговор про текущую собеседницу (её имя в заголовке моих ответов). Reply на моё сообщение — про собеседницу из него.
Если отправил что-то — просто скажи («отправил второй вариант»), или пришли следующий скриншот.

/c имя — переключиться (без имени — список)
/list — все собеседницы
/memory [имя] — что я о ней знаю
/remember текст — запомнить факт про текущую собеседницу (/remember me текст — про тебя)
/new имя — завести новую вручную
/alias имя — добавить другое имя текущей
/undo — откатить последнюю загрузку скриншотов
/model [slug] — модель для ответов
/status — вход, модель, расход`;

bot.command(["start", "help"], (ctx) => ctx.reply(HELP));

bot.command("list", async (ctx) => {
  const rows = db.prepare(
    `SELECT c.id, c.name, c.last_activity_at AS last, GROUP_CONCAT(DISTINCT t.platform) AS apps,
            (SELECT COUNT(*) FROM messages m JOIN threads th ON th.id = m.thread_id WHERE th.contact_id = c.id) AS n
       FROM contacts c LEFT JOIN threads t ON t.contact_id = c.id WHERE c.status != 'archived'
      GROUP BY c.id ORDER BY COALESCE(c.last_activity_at, c.created_at) DESC`,
  ).all() as { id: number; name: string; last: string | null; apps: string | null; n: number }[];
  const cur = currentContactId(db);
  const kb = new InlineKeyboard();
  rows.forEach((r) => kb.text(`${r.id === cur ? "▶️ " : ""}${r.name}`, `sw:${r.id}`).row());
  await ctx.reply(
    rows.map((r) => `${r.id === cur ? "▶️" : "•"} <b>${esc(r.name)}</b> · ${esc(r.apps ?? "-")} · ${r.n} сообщ. · ${r.last?.slice(0, 10) ?? "?"}`).join("\n") || "Пока никого.",
    { parse_mode: "HTML", reply_markup: kb },
  );
});

bot.command("c", async (ctx) => {
  const q = ctx.match.trim();
  if (!q) {
    const kb = new InlineKeyboard();
    listContacts(db).forEach((c) => kb.text(c.name, `sw:${c.id}`).row());
    return ctx.reply("С кем?", { reply_markup: kb });
  }
  const found = findByName(db, q);
  if (found.length === 1) {
    setSetting(db, "current_contact_id", String(found[0]!.id));
    return ctx.reply(`Теперь говорим про <b>${esc(found[0]!.name)}</b>.`, { parse_mode: "HTML" });
  }
  const kb = new InlineKeyboard();
  (found.length ? found : listContacts(db)).forEach((c) => kb.text(c.name, `sw:${c.id}`).row());
  return ctx.reply(found.length ? "Несколько подходят:" : `Не нашёл «${q}». Выбери или /new ${q}`, { reply_markup: kb });
});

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

bot.command("memory", async (ctx) => {
  const q = ctx.match.trim();
  const c = q ? findByName(db, q)[0] : getContact(db, currentContactId(db) ?? -1);
  if (!c) return ctx.reply("Про кого? /memory имя");
  const items = activeMemory(db, c.id);
  const dossier = db.prepare("SELECT json FROM dossiers WHERE contact_id = ? ORDER BY id DESC LIMIT 1").get(c.id) as { json: string } | undefined;
  const summary = dossier ? (JSON.parse(dossier.json) as { summary_ru: string }).summary_ru : "";
  const html = [
    `🧠 <b>${esc(c.name)}</b>`,
    summary ? `\n<i>${esc(summary)}</i>` : "",
    items.length ? `\n${items.map((m) => `• [${m.kind}${m.source === "user" ? ", с твоих слов" : ""}] ${esc(m.text)}`).join("\n")}` : "\nОтдельных записей пока нет.",
  ].join("\n");
  for (const part of chunks(html)) await ctx.reply(part, { parse_mode: "HTML" });
});

bot.command("remember", async (ctx) => {
  let text = ctx.match.trim();
  let cid: number | null | undefined = currentContactId(db);
  if (text.startsWith("me ")) {
    cid = null;
    text = text.slice(3).trim();
  }
  if (!text) return ctx.reply("Напиши: /remember текст (или /remember me текст — про тебя)");
  if (cid === undefined) return ctx.reply("Сначала выбери собеседницу: /c имя");
  addMemory(db, cid, "fact", text, "user");
  return ctx.reply(`🧠 Запомнил${cid === null ? " про тебя" : ` про ${getContact(db, cid)?.name}`}.`);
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
      `Текущая: ${getContact(db, currentContactId(db) ?? -1)?.name ?? "—"}`,
    ].join("\n"),
  );
});

// ---------- plain text: talk about the current contact ----------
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
    // Reply to one of my messages binds to that contact.
    let contactId: number | undefined;
    if (replyTo) {
      const t = db.prepare("SELECT contact_id FROM turns WHERE tg_message_id = ?").get(replyTo) as { contact_id: number } | undefined;
      contactId = t?.contact_id;
    }
    contactId ??= currentContactId(db);
    const c = contactId ? getContact(db, contactId) : undefined;
    if (!c) {
      await sendHtml(chatId, "Про кого? Пришли скриншот или выбери: /c имя");
      return;
    }
    if (contactId !== currentContactId(db)) setSetting(db, "current_contact_id", String(contactId));
    try {
      const turn = await withTyping(chatId, () => runTurn(db, c.id, text));
      await sendTurn(chatId, c.id, { name: c.name }, turn, msgId);
    } catch (e) {
      await sendHtml(chatId, `❌ ${esc(explainLlmError(e))}`);
    }
  });
});

bot.catch((err) => console.error("bot error:", err.message));

await bot.api.setMyCommands([
  { command: "list", description: "Все собеседницы" },
  { command: "c", description: "Переключиться: /c имя" },
  { command: "memory", description: "Что я о ней знаю" },
  { command: "remember", description: "Запомнить факт" },
  { command: "undo", description: "Откатить последнюю загрузку" },
  { command: "status", description: "Вход, модель, расход" },
  { command: "help", description: "Как пользоваться" },
]);
console.log("bot started (long polling)");
await bot.start({ drop_pending_updates: false, onStart: (me) => console.log(`@${me.username} ready`) });
