/**
 * Import chats from Telegram / Instagram / WhatsApp exports into the local DB.
 *   npm run import -- list <path> [--me "Your Name"] [--all]
 *   npm run import -- add <path> --pick 1,3,5 [--contact <id>] [--me "Your Name"]
 *   npm run import -- contacts
 *   npm run import -- link <threadId> --to <contactId>
 *   npm run import -- rename <contactId> <name>
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db/db.ts";
import { loadExport, listable } from "../src/import/load.ts";
import { storeThread, linkThread } from "../src/import/store.ts";
import type { ImportedThread } from "../src/import/types.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(n);
  return i >= 0 ? rest[i + 1] : undefined;
};
const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
const day = (iso?: string) => (iso ? iso.slice(0, 10) : "?");

function fingerprint(path: string): string {
  const h = createHash("sha256");
  const add = (p: string) => {
    const st = statSync(p);
    if (st.isDirectory()) for (const e of readdirSync(p).sort()) add(join(p, e));
    else if (/\.(json|txt)$/.test(p)) h.update(readFileSync(p));
  };
  add(path);
  return h.digest("hex");
}

function row(i: number, t: ImportedThread) {
  const me = t.messages.filter((m) => m.sender === "me").length;
  const her = t.messages.length - me;
  return `${String(i).padStart(3)}  ${t.platform.padEnd(9)} ${t.title.slice(0, 28).padEnd(28)} ${String(t.messages.length).padStart(6)} (${me}/${her})  ${day(t.messages[0]?.sentAt)} → ${day(t.messages.at(-1)?.sentAt)}`;
}

switch (cmd) {
  case "list": {
    const path = positional[0];
    if (!path) throw new Error("Usage: list <path>");
    const threads = listable(await loadExport(path, { me: flag("--me"), log: console.log }), rest.includes("--all"));
    console.log("  #  platform  name                          msgs (me/her)  first → last");
    threads.forEach((t, i) => console.log(row(i + 1, t)));
    console.log(`\n${threads.length} chats. Import with: npm run import -- add ${path} --pick 1,2,...`);
    break;
  }
  case "add": {
    const path = positional[0];
    const pick = flag("--pick");
    if (!path || !pick) throw new Error("Usage: add <path> --pick 1,3,5 [--contact <id>]");
    const threads = listable(await loadExport(path, { me: flag("--me"), log: console.log }), rest.includes("--all"));
    const picked = pick.split(",").map((s) => {
      const t = threads[Number(s.trim()) - 1];
      if (!t) throw new Error(`No chat #${s}`);
      return t;
    });
    const contact = flag("--contact");
    if (contact && picked.length > 1) throw new Error("--contact works with a single --pick");
    const db = openDb();
    const importId = Number(
      db.prepare("INSERT INTO imports (platform, file_path, file_sha256) VALUES (?, ?, ?)").run(picked[0]!.platform, path, fingerprint(path)).lastInsertRowid,
    );
    const stats = picked.map((t) => {
      const r = storeThread(db, t, { importId, contactId: contact ? Number(contact) : undefined });
      console.log(`${t.platform} "${t.title}": +${r.added} messages (${r.skipped} already there) → contact #${r.contactId}${r.newContact ? " (new)" : ""}, thread #${r.threadId}`);
      return { title: t.title, ...r };
    });
    db.prepare("UPDATE imports SET stats_json = ? WHERE id = ?").run(JSON.stringify(stats), importId);
    break;
  }
  case "contacts": {
    const db = openDb();
    const rows = db
      .prepare(
        `SELECT c.id, c.name, c.status, c.last_activity_at AS last, th.id AS thread_id, th.platform, th.display_name,
                (SELECT COUNT(*) FROM messages m WHERE m.thread_id = th.id) AS n
           FROM contacts c LEFT JOIN threads th ON th.contact_id = c.id
          ORDER BY c.last_activity_at DESC, c.id, th.id`,
      )
      .all() as { id: number; name: string; status: string; last: string | null; thread_id: number | null; platform: string | null; display_name: string | null; n: number }[];
    let cur = -1;
    for (const r of rows) {
      if (r.id !== cur) {
        console.log(`#${r.id} ${r.name}  [${r.status}]  last: ${day(r.last ?? undefined)}`);
        cur = r.id;
      }
      if (r.thread_id) console.log(`     thread #${r.thread_id} ${r.platform} "${r.display_name}" — ${r.n} msgs`);
    }
    if (!rows.length) console.log("No contacts yet.");
    break;
  }
  case "link": {
    const threadId = Number(positional[0]);
    const to = Number(flag("--to"));
    if (!threadId || !to) throw new Error("Usage: link <threadId> --to <contactId>");
    linkThread(openDb(), threadId, to);
    console.log(`Thread #${threadId} moved to contact #${to}.`);
    break;
  }
  case "rename": {
    const id = Number(positional[0]);
    const name = positional.slice(1).join(" ");
    if (!id || !name) throw new Error("Usage: rename <contactId> <name>");
    openDb().prepare("UPDATE contacts SET name = ? WHERE id = ?").run(name, id);
    console.log(`Contact #${id} is now "${name}".`);
    break;
  }
  default:
    console.log("Commands: list <path> | add <path> --pick 1,2 | contacts | link <threadId> --to <contactId> | rename <contactId> <name>");
}
