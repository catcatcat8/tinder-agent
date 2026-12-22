/** Text comparison for matching chat messages across screenshots and exports. */

export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** 0..1, on normalized text. Emoji-only messages compare raw. */
export function similarity(a: string, b: string): number {
  let x = normalize(a);
  let y = normalize(b);
  if (!x && !y) {
    x = a.trim();
    y = b.trim();
  }
  if (!x.length && !y.length) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** Word overlap (Dice on word multisets): survives reordered or merged bubbles, unlike edit distance. */
export function wordSimilarity(a: string, b: string): number {
  const wa = normalize(a).split(" ").filter(Boolean);
  const wb = normalize(b).split(" ").filter(Boolean);
  if (!wa.length && !wb.length) return 1;
  const left = new Map<string, number>();
  for (const w of wa) left.set(w, (left.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of wb) {
    const n = left.get(w) ?? 0;
    if (n > 0) {
      common++;
      left.set(w, n - 1);
    }
  }
  return (2 * common) / (wa.length + wb.length);
}

/** Is `part` (a cut-off bubble) the beginning of `full`? */
export function isPrefixOf(part: string, full: string): boolean {
  const p = normalize(part);
  const f = normalize(full);
  if (p.length < 5) return false;
  return similarity(p, f.slice(0, p.length)) >= 0.85;
}

const FILLER = new Set(["haha", "hahaha", "ok", "okay", "lol", "yes", "no", "yeah", "hi", "hello", "hey", "thanks", "thank you", "good night", "nice", "wow", "oh", "ohh", "sure"]);

/** Short stock replies ("haha", "ok", "❤️") are not evidence that two chats are the same. */
export function isSubstantive(s: string): boolean {
  const n = normalize(s);
  if (n.length < 8) return false;
  if (FILLER.has(n)) return false;
  if (/^(ha)+h?$/.test(n.replace(/ /g, ""))) return false;
  return true;
}
