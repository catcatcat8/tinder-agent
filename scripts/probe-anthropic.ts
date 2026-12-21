/**
 * P4: Claude via API credits (Max plan credits linked to a Console org). Uses ANTHROPIC_API_KEY from .env.
 *   npm run probe:anthropic -- [--model claude-opus-5-5] [--image path/to/screenshot.png]
 * Server-side refusal fallback is enabled (beta server-side-fallback-2026-07-01, fallbacks: "default").
 */
import { readFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { redBluePng, mediaTypeFor } from "./lib/test-image.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const model = opt("--model") ?? "claude-opus-5-5";
const imagePath = opt("--image");

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY is not set (put it in .env). Use a key from the Console org linked to your Max API credits.");
  process.exit(1);
}
const client = new Anthropic();

const Transcript = z.object({
  description: z.string(),
  messages: z.array(z.object({ sender: z.enum(["me", "her", "unknown"]), text: z.string() })),
  contact_name: z.string().nullable(),
});

const png = imagePath ? await readFile(imagePath) : redBluePng();
const prompt = imagePath
  ? "This is a screenshot of a chat in a dating app. Transcribe visible messages in order (right-aligned bubbles are 'me'). Give the other person's name if visible. Put a one-line summary in description."
  : "Describe the image in `description` (which colors are on the left and right halves). Leave messages empty and contact_name null.";

const t0 = Date.now();
const msg = await client.beta.messages.parse({
  model,
  max_tokens: 16000,
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default",
  output_config: { effort: "medium", format: betaZodOutputFormat(Transcript) },
  messages: [{
    role: "user",
    content: [
      { type: "image", source: { type: "base64", media_type: mediaTypeFor(imagePath ?? "x.png"), data: png.toString("base64") } },
      { type: "text", text: prompt },
    ],
  }],
});

console.log(`model: ${msg.model}  stop_reason: ${msg.stop_reason}  ${Date.now() - t0}ms`);
console.log(`usage: in=${msg.usage.input_tokens} out=${msg.usage.output_tokens}`);
if (msg.stop_reason === "refusal") {
  console.log("Refused.");
  process.exit(1);
}
console.log(JSON.stringify(msg.parsed_output, null, 2));
