/**
 * TranscriptMerger: put messages from screenshots into a stored thread without duplicates.
 * Pure functions on arrays; the DB side (apply) is at the bottom.
 */
import type { DB } from "../db/db.ts";
import { tx } from "../db/db.ts";
import { isPrefixOf, isSubstantive, similarity } from "./text.ts";

export interface Msg {
  id?: number; // set for stored messages
  sender: "me" | "her" | "system";
  text: string;
  kind?: string;
  partial?: boolean;
  /** Stored from my words ("I sent ..."), not yet seen on a screenshot. */
  reported?: boolean;
  sentAt?: string | null;
}

export interface MergedItem extends Msg {
  isNew: boolean;
  /** Stored partial message completed by a fuller version. */
  updatedText?: string;
  gapBefore?: boolean;
}

export function sameMessage(a: Msg, b: Msg): boolean {
  if (a.sender !== b.sender) return false;
  if (similarity(a.text, b.text) >= 0.9) return true;
  if (a.partial && isPrefixOf(a.text, b.text)) return true;
  if (b.partial && isPrefixOf(b.text, a.text)) return true;
  return false;
}

/** Monotone alignment maximizing substantive matches (LCS with weights). Returns [incIdx, baseIdx] pairs. */
function align(base: Msg[], inc: Msg[]): [number, number][] {
  const n = inc.length;
  const m = base.length;
  const W = (i: number, j: number) => {
    if (!sameMessage(inc[i]!, base[j]!)) return 0;
    return isSubstantive(inc[i]!.text) || isSubstantive(base[j]!.text) ? 1 : 0.05;
  };
  const dp: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const w = W(i, j);
      dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!, w > 0 ? w + dp[i + 1]![j + 1]! : 0);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const w = W(i, j);
    if (w > 0 && Math.abs(dp[i]![j]! - (w + dp[i + 1]![j + 1]!)) < 1e-9) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

export interface MergeResult {
  items: MergedItem[];
  added: number;
  /** Substantive matched messages: evidence of overlap. */
  matched: number;
  /** Incoming messages dropped because they conflicted with stored ones in the overlap. */
  ignored: number;
  ignoredMsgs: Msg[];
  /** Stored "I sent ..." messages that the screenshot contradicts (it shows something else there): to delete. */
  dropped: Msg[];
  gap: boolean;
}

/**
 * Merge incoming (chronological) into base (chronological).
 * - overlap with the end of base: append the rest;
 * - overlap with the start of base: prepend the earlier part;
 * - unmatched incoming between two matches where base has nothing: insert (missed earlier);
 * - no overlap: append after a gap marker (when base is not empty).
 */
export function mergeMessages(base: Msg[], inc: Msg[]): MergeResult {
  const asOld = (b: Msg): MergedItem => ({ ...b, isNew: false });
  const asNew = (x: Msg, gapBefore = false): MergedItem => ({ ...x, isNew: true, gapBefore });
  const pairs = align(base, inc).filter(([i, j]) => sameMessage(inc[i]!, base[j]!));
  const matched = pairs.filter(([i, j]) => isSubstantive(inc[i]!.text) || isSubstantive(base[j]!.text)).length;

  if (!base.length) return { items: inc.map((x) => asNew(x)), added: inc.length, matched: 0, ignored: 0, ignoredMsgs: [], dropped: [], gap: false };
  if (!matched) {
    return { items: [...base.map(asOld), ...inc.map((x, k) => asNew(x, k === 0))], added: inc.length, matched: 0, ignored: 0, ignoredMsgs: [], dropped: [], gap: true };
  }

  const items: MergedItem[] = [];
  const dropped: Msg[] = [];
  const ignoredMsgs: Msg[] = [];
  // Stored messages that are only my words ("I sent ...") yield to what a screenshot shows in the same place.
  const onlyReported = (xs: Msg[]) => xs.length > 0 && xs.every((b) => b.reported);
  let bi = 0;
  let ii = 0;
  pairs.forEach(([pi, pj], k) => {
    const baseBetween = base.slice(bi, pj);
    const incBetween = inc.slice(ii, pi);
    if (k === 0) {
      // Above the first match with older history stored: the screen's cut-off top edge, the stored version stays.
      if (pj === 0) items.push(...incBetween.map((x) => asNew(x)));
      items.push(...baseBetween.map(asOld));
    } else if (incBetween.length && onlyReported(baseBetween)) {
      dropped.push(...baseBetween);
      items.push(...incBetween.map((x) => asNew(x)));
    } else {
      items.push(...baseBetween.map(asOld));
      if (!baseBetween.length) items.push(...incBetween.map((x) => asNew(x)));
      else ignoredMsgs.push(...incBetween);
    }
    const b = base[pj]!;
    const x = inc[pi]!;
    const completes = b.partial && !x.partial && x.text.length > b.text.length;
    items.push({ ...b, isNew: false, ...(completes ? { updatedText: x.text } : b.reported ? { updatedText: x.text } : {}) });
    bi = pj + 1;
    ii = pi + 1;
  });
  const baseRest = base.slice(bi);
  const incRest = inc.slice(ii);
  if (!baseRest.length) items.push(...incRest.map((x) => asNew(x)));
  else if (incRest.length && onlyReported(baseRest)) {
    dropped.push(...baseRest);
    items.push(...incRest.map((x) => asNew(x)));
  } else {
    items.push(...baseRest.map(asOld));
    ignoredMsgs.push(...incRest);
  }
  return { items, added: items.filter((x) => x.isNew).length, matched, ignored: ignoredMsgs.length, ignoredMsgs, dropped, gap: false };
}

/** Merge several screenshots of one chat (in order) into one sequence. */
export function mergeScreens(screens: Msg[][]): Msg[] {
  let acc: Msg[] = [];
  for (const s of screens) {
    acc = mergeMessages(acc, s).items.map(({ isNew: _n, gapBefore: _g, updatedText, ...m }) => (updatedText ? { ...m, text: updatedText, partial: false } : m));
  }
  return acc;
}

// ---------- DB ----------

export function threadMessages(db: DB, threadId: number): (Msg & { id: number; seq: number })[] {
  return (
    db.prepare("SELECT id, seq, sender, text, kind, status, sent_at FROM messages WHERE thread_id = ? ORDER BY seq").all(threadId) as {
      id: number; seq: number; sender: Msg["sender"]; text: string; kind: string; status: string; sent_at: string | null;
    }[]
  ).map((r) => ({ id: r.id, seq: r.seq, sender: r.sender, text: r.text, kind: r.kind, partial: r.status === "partial", reported: r.status === "reported_sent", sentAt: r.sent_at }));
}

export interface ApplyResult extends MergeResult {
  newIds: number[];
  /** Full rows of deleted "I sent ..." messages, so /undo can put them back. */
  droppedRows: Record<string, unknown>[];
}

/** Merge into a stored thread and write the result. `source_ref` = upload id, so /undo can remove it. */
export function mergeIntoThread(db: DB, threadId: number, inc: Msg[], sourceRef: string): ApplyResult {
  return tx(db, () => {
    const stored = threadMessages(db, threadId);
    // Screens usually show the recent part: align against the tail first, the whole thread if that fails.
    const TAIL = 400;
    let offset = Math.max(0, stored.length - TAIL);
    let res = mergeMessages(stored.slice(offset), inc);
    if (!res.matched && offset > 0) {
      const full = mergeMessages(stored, inc);
      if (full.matched) {
        res = full;
        offset = 0;
      }
    }
    const items = [...stored.slice(0, offset).map((s) => ({ ...s, isNew: false }) as MergedItem), ...res.items];
    const droppedRows = res.dropped
      .map((d) => db.prepare("SELECT * FROM messages WHERE id = ?").get(d.id!) as Record<string, unknown> | undefined)
      .filter((r): r is Record<string, unknown> => !!r);
    for (const r of droppedRows) db.prepare("DELETE FROM messages WHERE id = ?").run(r.id as number);

    const ins = db.prepare(
      `INSERT INTO messages (thread_id, seq, sender, text, kind, sent_at, status, source, source_ref, gap_before)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'screenshot', ?, ?)`,
    );
    const upd = db.prepare("UPDATE messages SET text = ?, status = 'observed' WHERE id = ?");
    const newIds: number[] = [];
    // Seq for new items: between the stored neighbours (fractional).
    const seqOf = (it: MergedItem) => (stored.find((s) => s.id === it.id)?.seq ?? 0);
    for (let k = 0; k < items.length; k++) {
      const it = items[k]!;
      if (!it.isNew) {
        if (it.updatedText && it.id) upd.run(it.updatedText, it.id);
        continue;
      }
      // run of new items k..e
      let e = k;
      while (e + 1 < items.length && items[e + 1]!.isNew) e++;
      const prev = k > 0 ? seqOf(items[k - 1]!) : undefined;
      const next = e + 1 < items.length ? seqOf(items[e + 1]!) : undefined;
      const lo = prev ?? (next !== undefined ? next - (e - k + 2) : 0);
      const hi = next ?? lo + (e - k + 2);
      const step = (hi - lo) / (e - k + 2);
      for (let q = k; q <= e; q++) {
        const x = items[q]!;
        const r = ins.run(threadId, lo + step * (q - k + 1), x.sender, x.text, x.kind ?? "text", x.sentAt ?? null, x.partial ? "partial" : "observed", sourceRef, x.gapBefore ? 1 : 0);
        newIds.push(Number(r.lastInsertRowid));
      }
      k = e;
    }
    return { ...res, newIds, droppedRows };
  });
}
