/**
 * Telegram Desktop export, "Machine-readable JSON": result.json.
 * Either a full export ({ personal_information, chats: { list: [...] } }) or a single chat ({ name, type, id, messages }).
 */
import type { ImportedMessage, ImportedThread, Kind } from "./types.ts";

type TextPart = string | { type: string; text: string };
interface TgMessage {
  id: number;
  type: "message" | "service" | string;
  date?: string;
  date_unixtime?: string;
  from?: string | null;
  from_id?: string;
  actor_id?: string;
  action?: string;
  text?: string | TextPart[];
  media_type?: string;
  photo?: string;
  file?: string;
  sticker_emoji?: string;
  forwarded_from?: string;
  discard_reason?: string;
  duration_seconds?: number;
}
interface TgChat {
  name?: string | null;
  type: string;
  id: number;
  messages: TgMessage[];
}

const flatten = (t: string | TextPart[] | undefined): string =>
  t === undefined ? "" : typeof t === "string" ? t : t.map((p) => (typeof p === "string" ? p : p.text)).join("");

function kindOf(m: TgMessage): Kind {
  if (m.photo) return "photo";
  switch (m.media_type) {
    case "sticker": return "sticker";
    case "voice_message":
    case "audio_file": return "voice";
    case "video_message":
    case "video_file": return "video";
    case "animation": return "gif";
  }
  return m.file ? "other" : "text";
}

function placeholder(kind: Kind, m: TgMessage): string {
  switch (kind) {
    case "photo": return "[photo]";
    case "video": return "[video]";
    case "voice": return `[voice${m.duration_seconds ? ` ${m.duration_seconds}s` : ""}]`;
    case "sticker": return `[sticker${m.sticker_emoji ? ` ${m.sticker_emoji}` : ""}]`;
    case "gif": return "[gif]";
    default: return "[file]";
  }
}

export function parseTelegram(json: unknown): ImportedThread[] {
  const root = json as { chats?: { list: TgChat[] }; personal_information?: { user_id: number } } & Partial<TgChat>;
  const chats: TgChat[] = root.chats?.list ?? (Array.isArray(root.messages) ? [root as TgChat] : []);
  if (!chats.length) throw new Error("Not a Telegram export: no chats found");
  const myId = root.personal_information ? `user${root.personal_information.user_id}` : undefined;

  return chats.map((chat) => {
    const peerId = `user${chat.id}`; // in a personal chat, the chat id is the other user's id
    const messages: ImportedMessage[] = [];
    for (const m of chat.messages) {
      const sentAt = m.date_unixtime ? new Date(Number(m.date_unixtime) * 1000).toISOString() : undefined;
      if (m.type === "service") {
        if (m.action === "phone_call") {
          messages.push({
            externalId: String(m.id),
            sender: m.actor_id === peerId ? "her" : "me",
            text: `[call${m.duration_seconds ? ` ${Math.round(m.duration_seconds / 60)} min` : m.discard_reason === "missed" ? " missed" : ""}]`,
            kind: "call",
            sentAt,
          });
        }
        continue;
      }
      const kind = kindOf(m);
      const body = flatten(m.text);
      const text = [kind !== "text" ? placeholder(kind, m) : "", m.forwarded_from ? `[forwarded from ${m.forwarded_from}]` : "", body]
        .filter(Boolean)
        .join(" ");
      if (!text) continue;
      const sender = m.from_id === peerId ? "her" : myId ? (m.from_id === myId ? "me" : "her") : "me";
      messages.push({ externalId: String(m.id), sender, text, kind, sentAt });
    }
    return {
      platform: "telegram" as const,
      externalId: String(chat.id),
      title: chat.name ?? "(deleted account)",
      isPersonal: chat.type === "personal_chat",
      messages,
    };
  });
}
