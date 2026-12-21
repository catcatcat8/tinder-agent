/**
 * Telegram bot entry point: long polling, answers only TELEGRAM_OWNER_ID in a private chat.
 *   npm start
 */
import { openDb } from "../db/db.ts";
import { createBot, COMMANDS } from "./app.ts";

const token = process.env.TELEGRAM_BOT_TOKEN;
const owner = Number(process.env.TELEGRAM_OWNER_ID);
if (!token || !owner) {
  console.error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID in .env");
  process.exit(1);
}

const { bot } = createBot({ token, owner, db: openDb() });
await bot.api.setMyCommands(COMMANDS);
console.log("bot started (long polling)");
await bot.start({ drop_pending_updates: false, onStart: (me) => console.log(`@${me.username} ready`) });
