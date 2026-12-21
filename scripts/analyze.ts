/**
 * Build dossiers for contacts (GPT reads each full history) and write them as Markdown for review.
 *   npm run analyze -- [contactId ...]     (default: all contacts)
 * Output: ~/.tinder-agent/dossiers/<id>-<name>.md
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../src/config/paths.ts";
import { openDb } from "../src/db/db.ts";
import { buildDossier, dossierMarkdown } from "../src/core/dossier.ts";

const db = openDb();
const ids = process.argv.slice(2).map(Number).filter(Boolean);
const contacts = (db.prepare("SELECT id, name FROM contacts ORDER BY id").all() as { id: number; name: string }[]).filter(
  (c) => !ids.length || ids.includes(c.id),
);
const outDir = join(dataDir, "dossiers");
mkdirSync(outDir, { recursive: true, mode: 0o700 });

const results = await Promise.allSettled(
  contacts.map(async (c) => {
    const d = await buildDossier(db, c.id, console.log);
    const file = join(outDir, `${c.id}-${c.name.replace(/[^\p{L}\p{N}]+/gu, "_")}.md`);
    writeFileSync(file, dossierMarkdown(c.name, d), { mode: 0o600 });
    return file;
  }),
);
results.forEach((r, i) => console.log(r.status === "fulfilled" ? `OK   ${r.value}` : `FAIL ${contacts[i]!.name}: ${(r.reason as Error).message}`));
