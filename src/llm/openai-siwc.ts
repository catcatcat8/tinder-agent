/**
 * Responses API over a ChatGPT-plan OAuth token (SIWC).
 * Rules from the docs: store:false, stream:true, input as an array, success only on response.completed.
 */
import OpenAI from "openai";
import type { ResponseCreateParamsStreaming, Response } from "openai/resources/responses/responses";
import { getAccessToken } from "../auth/openai-oauth.ts";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

export async function siwcClient(): Promise<OpenAI> {
  return new OpenAI({ apiKey: await getAccessToken(), baseURL: OPENAI_BASE_URL, maxRetries: 0 });
}

export type SiwcParams = Omit<ResponseCreateParamsStreaming, "store" | "stream">;

export interface SiwcResult {
  response: Response;
  text: string;
  ms: number;
}

export class SiwcError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly param: string | undefined;
  constructor(message: string, info: { status?: number; code?: string; param?: string } = {}) {
    super(message);
    this.status = info.status;
    this.code = info.code;
    this.param = info.param;
  }
}

/** One streamed Responses call, collected into a final response. Throws SiwcError on any failure. */
export async function siwcCall(client: OpenAI, params: SiwcParams): Promise<SiwcResult> {
  const t0 = Date.now();
  let stream;
  try {
    stream = await client.responses.create({ ...params, store: false, stream: true });
  } catch (e) {
    throw toSiwcError(e);
  }
  let text = "";
  let final: Response | undefined;
  try {
    for await (const ev of stream) {
      switch (ev.type) {
        case "response.output_text.delta":
          text += ev.delta;
          break;
        case "response.completed":
          final = ev.response;
          break;
        case "response.failed":
          throw new SiwcError(`response.failed: ${ev.response.error?.code ?? "unknown"} ${ev.response.error?.message ?? ""}`, {
            code: ev.response.error?.code ?? undefined,
          });
        case "response.incomplete":
          throw new SiwcError(`response.incomplete: ${ev.response.incomplete_details?.reason ?? "unknown"}`, {
            code: "incomplete",
          });
        case "error":
          throw new SiwcError(`stream error: ${ev.code ?? ""} ${ev.message}`, {
            code: ev.code ?? undefined,
            param: ev.param ?? undefined,
          });
      }
    }
  } catch (e) {
    throw toSiwcError(e);
  }
  if (!final) throw new SiwcError("Stream ended without response.completed", { code: "no_completed" });
  return { response: final, text: text || final.output_text || "", ms: Date.now() - t0 };
}

function toSiwcError(e: unknown): SiwcError {
  if (e instanceof SiwcError) return e;
  if (e instanceof OpenAI.APIError) {
    const err = (e.error ?? {}) as { code?: string; param?: string; message?: string };
    return new SiwcError(`HTTP ${e.status}: ${err.code ?? ""} ${err.message ?? e.message}`.trim(), {
      status: e.status,
      code: err.code ?? (e.code as string | undefined) ?? undefined,
      param: err.param ?? undefined,
    });
  }
  return new SiwcError(e instanceof Error ? e.message : String(e));
}

/** Account-specific model list. Note the response shape: `.models[]`, not `.data[]`. */
export async function listSiwcModels(): Promise<{ slug: string; display_name?: string; visibility?: string }[]> {
  const res = await fetch(`${OPENAI_BASE_URL}/models`, {
    headers: { Authorization: `Bearer ${await getAccessToken()}` },
  });
  const body = (await res.json().catch(() => ({}))) as {
    models?: { slug: string; display_name?: string; visibility?: string }[];
    error?: { code?: string; message?: string };
  };
  if (!res.ok) {
    throw new SiwcError(`GET /models HTTP ${res.status}: ${body.error?.code ?? ""} ${body.error?.message ?? ""}`, {
      status: res.status,
      code: body.error?.code,
    });
  }
  return body.models ?? [];
}
