/**
 * P2/P3: what does ChatGPT plan usage actually allow for this app?
 *   npm run probe:openai -- [--model gpt-6.2-sol] [--image path/to/screenshot.png ...]
 * Each probe is one small request (counts against the Plus 5-hour limit).
 */
import { readFile } from "node:fs/promises";
import { siwcClient, siwcCall, listSiwcModels, SiwcError, type SiwcParams } from "../src/llm/openai-siwc.ts";
import { redBluePng, mediaTypeFor } from "./lib/test-image.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const images = args.flatMap((a, i) => (args[i - 1] === "--image" ? [a] : []));

// 1. Models
console.log("== GET /v1/models");
let models: Awaited<ReturnType<typeof listSiwcModels>> = [];
try {
  models = await listSiwcModels();
  for (const m of models) console.log(`  ${m.visibility === "list" ? "*" : " "} ${m.slug}${m.display_name ? `  (${m.display_name})` : ""}`);
} catch (e) {
  console.log(`  FAILED: ${(e as Error).message}`);
  if ((e as SiwcError).code === "subscription_sharing_user_not_eligible")
    console.log("  -> This account/app is not eligible for ChatGPT plan usage. Fallback: Claude credits.");
  process.exit(1);
}
const listed = models.filter((m) => m.visibility === "list").map((m) => m.slug);
const model = opt("--model") ?? (listed.includes("gpt-6.2-sol") ? "gpt-6.2-sol" : listed[0]);
if (!model) {
  console.log("No models listed for this account.");
  process.exit(1);
}
console.log(`\nUsing model: ${model}\n`);

const client = await siwcClient();
type Row = { probe: string; ok: boolean; ms?: number; usage?: string; note: string };
const rows: Row[] = [];

async function probe(name: string, params: SiwcParams, check: (text: string, raw: any) => string) {
  process.stdout.write(`.. ${name}\n`);
  try {
    const r = await siwcCall(client, params);
    const u = r.response.usage;
    rows.push({
      probe: name,
      ok: true,
      ms: r.ms,
      usage: u ? `${u.input_tokens}/${u.output_tokens}/${u.output_tokens_details?.reasoning_tokens ?? 0}` : "-",
      note: check(r.text, r.response),
    });
  } catch (e) {
    const err = e as SiwcError;
    rows.push({ probe: name, ok: false, note: `${err.code ?? ""}${err.param ? ` param=${err.param}` : ""} ${err.message}`.trim() });
  }
}
const user = (text: string) => [{ role: "user" as const, content: text }];
const short = (s: string, n = 70) => (s.length > n ? s.slice(0, n) + "…" : s).replace(/\s+/g, " ");

await probe("hello + instructions", { model, instructions: "Reply in English, one short line.", input: user("Say exactly: Hello, world!") },
  (t) => short(t));

for (const effort of ["low", "medium", "high"] as const) {
  await probe(`reasoning.effort=${effort}`, { model, reasoning: { effort }, input: user("What is 17*23? Answer with the number only.") },
    (t) => short(t));
}

await probe("text.format json_schema (strict)", {
  model,
  input: user("Extract: 'Anna, 27, likes climbing and sushi'."),
  text: {
    format: {
      type: "json_schema",
      name: "person",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { name: { type: "string" }, age: { type: "integer" }, interests: { type: "array", items: { type: "string" } } },
        required: ["name", "age", "interests"],
      },
    },
  },
}, (t) => {
  try { JSON.parse(t); return `valid JSON: ${short(t)}`; } catch { return `NOT JSON: ${short(t)}`; }
});

await probe("strict function tool (tool_choice=required)", {
  model,
  input: user("Record that Anna is 27."),
  tool_choice: "required",
  tools: [{
    type: "function",
    name: "record_fact",
    description: "Record a fact about a person",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string" }, fact: { type: "string" } },
      required: ["name", "fact"],
    },
  }],
}, (_t, resp) => {
  const call = resp.output?.find((o: any) => o.type === "function_call");
  return call ? `function_call ${call.name}(${short(call.arguments, 60)})` : "no function_call in output";
});

// Image input: a generated red/blue image, plus any screenshots passed with --image.
const imageInputs: { label: string; dataUrl: string }[] = [
  { label: "generated red|blue", dataUrl: `data:image/png;base64,${redBluePng().toString("base64")}` },
];
for (const p of images) imageInputs.push({ label: p, dataUrl: `data:${mediaTypeFor(p)};base64,${(await readFile(p)).toString("base64")}` });

for (const img of imageInputs) {
  const isTest = img.label.startsWith("generated");
  await probe(`image: ${short(img.label, 40)}`, {
    model,
    input: [{
      role: "user",
      content: [
        { type: "input_text", text: isTest
          ? "What color is the left half and the right half of this image? Answer like: left=X, right=Y."
          : "This is a screenshot of a chat in a dating app. Transcribe the visible messages in order as lines 'me: ...' or 'her: ...' (right-aligned bubbles are mine). Then the other person's name if visible." },
        { type: "input_image", image_url: img.dataUrl, detail: "high" },
      ],
    }],
  }, (t) => (isTest ? short(t) : `\n${t}\n`));
}

console.log("\n== Results (usage = input/output/reasoning tokens)");
for (const r of rows) {
  console.log(`${r.ok ? "OK  " : "FAIL"} ${r.probe.padEnd(44)} ${String(r.ms ?? "").padStart(6)}ms  ${(r.usage ?? "").padEnd(14)} ${r.note}`);
}
