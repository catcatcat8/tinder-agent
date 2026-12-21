/**
 *   npm run memory -- list [contactId|me]
 *   npm run memory -- add <contactId|me> <fact|plan|preference|event|interpretation|hypothesis> <text...>
 *   npm run memory -- drop <memoryId>
 */
import { openDb } from "../src/db/db.ts";
import { addMemory, activeMemory, supersede, type MemoryKind } from "../src/core/memory.ts";

const [cmd, who, ...rest] = process.argv.slice(2);
const db = openDb();
const cid = (w?: string) => (w === "me" ? null : Number(w));

switch (cmd) {
  case "add": {
    const [kind, ...text] = rest;
    if (!who || !kind || !text.length) throw new Error("Usage: add <contactId|me> <kind> <text>");
    console.log(`#${addMemory(db, cid(who), kind as MemoryKind, text.join(" "))}`);
    break;
  }
  case "drop":
    supersede(db, Number(who));
    console.log(`#${who} superseded`);
    break;
  case "list":
  default: {
    const contacts = who
      ? [{ id: cid(who), name: who === "me" ? "me" : "" }]
      : [{ id: null, name: "me" }, ...(db.prepare("SELECT id, name FROM contacts ORDER BY id").all() as { id: number; name: string }[])];
    for (const c of contacts) {
      const items = activeMemory(db, c.id);
      if (!items.length) continue;
      console.log(`== ${c.name || `#${c.id}`}`);
      for (const m of items) console.log(`  #${m.id} [${m.kind}/${m.source}] ${m.text}`);
    }
  }
}
