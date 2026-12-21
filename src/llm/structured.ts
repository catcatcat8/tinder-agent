/** Structured (zod) call over ChatGPT plan usage, logged to llm_calls. */
import type { z } from "zod";
import { zodTextFormat } from "openai/helpers/zod";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import type { DB } from "../db/db.ts";
import { siwcClient, siwcCall, SiwcError } from "./openai-siwc.ts";

export type Effort = "low" | "medium" | "high";

export async function callStructured<T extends z.ZodType>(
  db: DB,
  req: { profile: string; model: string; effort: Effort; instructions: string; input: ResponseInputItem[]; schema: T; name: string },
): Promise<z.infer<T>> {
  const t0 = Date.now();
  try {
    const client = await siwcClient();
    const r = await siwcCall(client, {
      model: req.model,
      reasoning: { effort: req.effort },
      instructions: req.instructions,
      input: req.input,
      text: { format: zodTextFormat(req.schema, req.name) },
    });
    const u = r.response.usage;
    db.prepare("INSERT INTO llm_calls (profile, model, in_tok, out_tok, ms, status) VALUES (?, ?, ?, ?, ?, 'ok')").run(
      req.profile, req.model, u?.input_tokens ?? null, u?.output_tokens ?? null, r.ms,
    );
    return req.schema.parse(JSON.parse(r.text));
  } catch (e) {
    db.prepare("INSERT INTO llm_calls (profile, model, ms, status, error) VALUES (?, ?, ?, 'error', ?)").run(
      req.profile, req.model, Date.now() - t0, e instanceof SiwcError ? (e.code ?? e.message).slice(0, 200) : String(e).slice(0, 200),
    );
    throw e;
  }
}

/** Human-readable reason for an LLM failure (Russian, for the bot). */
export function explainLlmError(e: unknown): string {
  const code = (e as SiwcError)?.code ?? "";
  if (code === "not_signed_in") return "Нет входа в ChatGPT. Запусти: npm run auth:openai -- login";
  if (code === "subscription_sharing_usage_limit_exceeded") return "Лимит ChatGPT Plus на ближайшие часы исчерпан. Подожди или переключи модель (/model).";
  if (code === "subscription_sharing_usage_unavailable") return "ChatGPT временно недоступен для приложений. Попробуй позже.";
  if (code === "subscription_sharing_user_not_eligible") return "Аккаунт больше не допущен к использованию подписки в приложениях.";
  if ((e as { needsReauth?: boolean })?.needsReauth) return "Вход в ChatGPT истёк. Запусти: npm run auth:openai -- login";
  return `Ошибка модели: ${(e as Error)?.message ?? String(e)}`.slice(0, 300);
}
