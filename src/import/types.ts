export type Sender = "me" | "her" | "system";
export type Kind = "text" | "photo" | "video" | "voice" | "sticker" | "gif" | "link" | "reaction" | "call" | "other";

export interface ImportedMessage {
  /** Stable id for dedupe on re-import. */
  externalId: string;
  sender: Sender;
  text: string;
  kind: Kind;
  /** ISO time if the export has it: UTC with "Z", or local time without offset (WhatsApp). */
  sentAt?: string;
}

export interface ImportedThread {
  platform: "telegram" | "instagram" | "whatsapp" | "tinder";
  /** Stable thread id within the platform. */
  externalId: string;
  /** Other person's name as the app shows it. */
  title: string;
  /** False for groups and channels: not imported. */
  isPersonal: boolean;
  /** Chronological. */
  messages: ImportedMessage[];
}
