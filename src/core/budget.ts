/**
 * How much raw text goes into each prompt. Raw rows are never deleted: whatever does not fit
 * is shown through a summary (dossier for chats, summaries for discussions), and only once
 * that summary covers it.
 *
 * Numbers, measured on real data (Dec 2026): ~3 characters per token in transcripts, the fixed
 * part of every prompt (rules, style, my memory) is ~6.5k tokens, ChatGPT-plan calls get no prompt
 * caching, so every token of every request counts against the plan limit. gpt-6.2-sol has a 500k window,
 * so the limits below are about cost and attention, not about fitting.
 */
import type { DB } from "../db/db.ts";
import { getSetting } from "./settings.ts";

export const LIMITS = {
  /** Her chat shown verbatim: the newest messages up to this size (~1500-2000 messages). */
  chat_tail_tokens: 50_000,
  /** Discussion with the bot (per contact, and the free chat): compact when the uncovered part is bigger than this... */
  disc_trigger_tokens: 40_000,
  /** ...keeping this much of the newest turns verbatim. */
  disc_keep_tokens: 15_000,
  /** In the free chat, a mentioned contact's newest messages shown verbatim. */
  mention_tail_tokens: 8_000,
  /** First dossier for a new contact once she has this many messages. */
  dossier_first_msgs: 30,
  /** Refresh the dossier after this many new messages... */
  dossier_refresh_msgs: 150,
  /** ...or after this many days if there are at least dossier_refresh_min_msgs new ones. */
  dossier_refresh_days: 7,
  dossier_refresh_min_msgs: 20,
  /** Fold my corrections into the style digest when this many are new... */
  digest_lessons: 25,
  /** ...or when memory about me has grown to this many active items. */
  digest_me_memory: 40,
} as const;
export type LimitKey = keyof typeof LIMITS;

/** A limit, overridable with the setting "limit.<key>". */
export function limit(db: DB, k: LimitKey): number {
  const n = Number(getSetting(db, `limit.${k}`));
  return Number.isFinite(n) && n > 0 ? n : LIMITS[k];
}

/** Token estimate: ~3 chars per token for our mix of Russian, English and chat lines. */
export function est(s: string): number {
  return Math.ceil(s.length / 3);
}

/** Start index of the longest suffix whose total cost fits the budget (always at least the last item). */
export function tailStart(costs: number[], budget: number): number {
  let sum = 0;
  for (let i = costs.length - 1; i >= 0; i--) {
    sum += costs[i]!;
    if (sum > budget) return Math.min(i + 1, costs.length - 1);
  }
  return 0;
}

/**
 * Which items the prompt shows: the tail that fits the budget, plus anything older that no summary
 * covers yet (id > coveredUpto). Nothing is hidden unless a summary covers it.
 */
export function visible<T extends { id: number }>(items: T[], cost: (x: T) => number, budget: number, coveredUpto: number): { shown: T[]; hidden: number } {
  const start = tailStart(items.map(cost), budget);
  const shown = items.filter((x, i) => i >= start || x.id > coveredUpto);
  return { shown, hidden: items.length - shown.length };
}
