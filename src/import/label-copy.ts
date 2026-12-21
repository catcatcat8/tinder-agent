/** GPT labelling of copied Instagram chats, cached by content hash (re-runs cost nothing). */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { zodTextFormat } from "openai/helpers/zod";
import { dataDir } from "../config/paths.ts";
import { readJson, writeJsonSecure } from "../config/secure-file.ts";
import { siwcClient, siwcCall } from "../llm/openai-siwc.ts";
import { Labels, LABEL_INSTRUCTIONS, labelPrompt, expandRuns, type CopyFile } from "./instagram-copy.ts";

export const LABEL_MODEL = "gpt-6.3-astra";

export async function labelCopy(f: CopyFile, log: (s: string) => void = () => {}): Promise<ReturnType<typeof expandRuns>> {
  const prompt = labelPrompt(f);
  const key = createHash("sha256").update(LABEL_MODEL + LABEL_INSTRUCTIONS + prompt).digest("hex").slice(0, 16);
  const dir = join(dataDir, "cache");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cachePath = join(dir, `ig-labels-${key}.json`);
  const cached = await readJson<Labels>(cachePath);
  if (cached) return expandRuns(cached.runs, f.lines.length);

  const client = await siwcClient();
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    log(`  labelling ${f.lines.length} lines with ${LABEL_MODEL} (attempt ${attempt})...`);
    try {
      const r = await siwcCall(client, {
        model: LABEL_MODEL,
        reasoning: { effort: "medium" },
        instructions: LABEL_INSTRUCTIONS,
        input: [{ role: "user", content: prompt }],
        text: { format: zodTextFormat(Labels, "labels") },
      });
      const labels = Labels.parse(JSON.parse(r.text));
      const expanded = expandRuns(labels.runs, f.lines.length);
      await writeJsonSecure(cachePath, labels);
      const u = r.response.usage;
      log(`  done in ${Math.round(r.ms / 1000)}s, tokens in/out ${u?.input_tokens}/${u?.output_tokens}`);
      return expanded;
    } catch (e) {
      lastErr = e;
      log(`  failed: ${(e as Error).message}`);
    }
  }
  throw lastErr;
}
