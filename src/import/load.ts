/** Find exports under a path (any mix of formats) and parse them into threads. */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseTelegram } from "./telegram.ts";
import { parseTelegramHtml } from "./telegram-html.ts";
import { parseInstagram } from "./instagram.ts";
import { preprocessCopy, assembleCopy } from "./instagram-copy.ts";
import { labelCopy } from "./label-copy.ts";
import { parseWhatsApp, titleFromFileName } from "./whatsapp.ts";
import type { ImportedThread } from "./types.ts";

export interface LoadOptions {
  /** Your display name, if auto-detection is wrong. */
  me?: string;
  log?: (s: string) => void;
}

type Source =
  | { kind: "telegram-json"; path: string }
  | { kind: "telegram-html"; path: string }
  | { kind: "instagram-json"; path: string }
  | { kind: "instagram-copy"; path: string }
  | { kind: "whatsapp"; path: string };

function sniffTxt(path: string): Source {
  const head = readFileSync(path, "utf8").slice(0, 400).split("\n");
  return / · Instagram$/.test(head[1] ?? "") ? { kind: "instagram-copy", path } : { kind: "whatsapp", path };
}

export function findSources(path: string): Source[] {
  if (!existsSync(path)) throw new Error(`Not found: ${path}`);
  const st = statSync(path);
  if (st.isFile()) {
    if (path.endsWith(".json")) return [{ kind: "telegram-json", path }];
    if (path.endsWith(".txt")) return [sniffTxt(path)];
    if (path.endsWith(".zip")) throw new Error("Unzip the archive first, then point the importer at the folder.");
    return [];
  }
  const entries = readdirSync(path);
  if (entries.includes("result.json")) return [{ kind: "telegram-json", path: join(path, "result.json") }];
  if (entries.some((e) => /^messages\d*\.html$/.test(e))) return [{ kind: "telegram-html", path }];
  if (entries.some((e) => /^message_\d+\.json$/.test(e)) || entries.includes("your_instagram_activity") || entries.includes("messages") && existsSync(join(path, "messages", "inbox")))
    return [{ kind: "instagram-json", path }];
  return entries.sort().flatMap((e) => {
    const p = join(path, e);
    const s = statSync(p);
    if (s.isDirectory()) return findSources(p);
    if (e.endsWith(".txt") || e.endsWith(".json")) return findSources(p);
    return [];
  });
}

export async function loadExport(path: string, opts: LoadOptions = {}): Promise<ImportedThread[]> {
  const out: ImportedThread[] = [];
  for (const s of findSources(path)) {
    switch (s.kind) {
      case "telegram-json":
        out.push(...parseTelegram(JSON.parse(readFileSync(s.path, "utf8"))));
        break;
      case "telegram-html":
        out.push(parseTelegramHtml(s.path, opts.me));
        break;
      case "instagram-json":
        out.push(...parseInstagram(s.path, opts.me));
        break;
      case "instagram-copy": {
        opts.log?.(`${basename(s.path)}: Instagram text copy`);
        const f = preprocessCopy(readFileSync(s.path, "utf8"), statSync(s.path).mtime);
        out.push(assembleCopy(f, await labelCopy(f, opts.log)));
        break;
      }
      case "whatsapp": {
        const title =
          titleFromFileName(basename(s.path)) ?? titleFromFileName(basename(dirname(s.path))) ?? basename(s.path).replace(/\.txt$/i, "");
        out.push(parseWhatsApp(readFileSync(s.path, "utf8"), title, opts.me));
        break;
      }
    }
  }
  if (!out.length) throw new Error(`No Telegram, Instagram or WhatsApp export found in ${path}`);
  return out;
}

/** Personal threads, most recently active first: the order used for --pick numbers. */
export function listable(threads: ImportedThread[], all = false): ImportedThread[] {
  const last = (t: ImportedThread) => t.messages.at(-1)?.sentAt ?? "";
  return threads
    .filter((t) => (all || t.isPersonal) && t.messages.length > 0)
    .sort((a, b) => last(b).localeCompare(last(a)) || a.externalId.localeCompare(b.externalId));
}
