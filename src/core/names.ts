/**
 * Name matching for what I type: Latin or Cyrillic, Russian case endings, small typos.
 * "дарья" = "Daria" = "Darya", "оливию" = "Olivia", "сяо" = "Hsiao".
 */
import { levenshtein } from "./text.ts";

const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch",
  ъ: "", ы: "i", ь: "", э: "e", ю: "iu", я: "ia", і: "i", ї: "i", є: "e", ґ: "g",
};

/** A rough phonetic key in Latin letters: both spellings of one name should land on the same key. */
export function nameKey(s: string): string {
  let k = s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[а-яёіїєґ]/g, (ch) => CYR[ch] ?? ch)
    .replace(/[^a-z0-9]/g, "");
  k = k
    .replace(/ph/g, "f")
    .replace(/kh/g, "h")
    .replace(/th/g, "t")
    .replace(/ck/g, "k")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/c(?!h)/g, "k")
    .replace(/w/g, "v")
    .replace(/[yj]/g, "i")
    .replace(/^h(?=[^aeiou])/, "") // Hsiao = Сяо
    .replace(/(.)\1+/g, "$1");
  return k;
}

// Russian case endings, longest first: "Дарьей", "Алину", "Оливией", "Лине".
const ENDINGS = ["ой", "ей", "ою", "ею", "ом", "ем", "ы", "и", "у", "ю", "е", "а", "я", "ь", "й"];

function stems(word: string): string[] {
  const w = word.toLowerCase();
  if (!/[а-яё]/.test(w)) return [];
  return ENDINGS.filter((e) => w.endsWith(e) && w.length - e.length >= 3).map((e) => nameKey(w.slice(0, -e.length)));
}

const words = (s: string) => s.split(/[\s\-_.]+/).map(nameKey).filter(Boolean);

/** 2 = sure (same name in another script or spelling, longer form, Russian case); 1 = probably (typo, half-typed); 0 = no. */
export function nameScore(name: string, query: string): 0 | 1 | 2 {
  const a = nameKey(name);
  const b = nameKey(query);
  if (!a || !b) return name.trim() !== "" && name.trim() === query.trim() ? 2 : 0;
  if (a === b) return 2;
  // Whole words: "Phuong Anh" vs "Phuong Anh Tran"
  const [ws, wl] = [words(name), words(query)].sort((x, y) => x.length - y.length) as [string[], string[]];
  if (ws.length && ws.length < wl.length && ws.every((w, i) => w === wl[i])) return 2;
  // Russian case ending on what I typed: "Дарьей" -> "Дар" + Daria
  if (stems(query).some((st) => st.length >= Math.max(3, a.length - 2) && a.startsWith(st))) return 2;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  if (s.length >= 3 && l.startsWith(s)) return 1; // half-typed: "Nad"
  const d = levenshtein(a, b);
  const n = Math.min(a.length, b.length);
  if ((n >= 4 && d <= 1) || (n >= 7 && d <= 2)) return 1;
  return 0;
}
