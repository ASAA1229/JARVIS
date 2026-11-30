/**
 * Weighted Damerau-Levenshtein (optimal string alignment) with keyboard-adjacency weighting.
 *
 * Costs: insertion/deletion 1 (0.6 when it only repeats a neighbouring letter, the classic double-letter
 * slip); substitution 1, or 0.5 when the two keys are neighbours on a QWERTY keyboard; adjacent
 * transposition 0.6. Any edit at the first character costs 0.5 extra, because people rarely mistype
 * the first letter of a word.
 */

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const NEIGHBOURS = new Map<string, Set<string>>();
(function buildKeyboard() {
  const position = new Map<string, [number, number]>();
  ROWS.forEach((row, r) => [...row].forEach((ch, c) => position.set(ch, [r, c + r * 0.35])));
  for (const [a, [ar, ac]] of position) {
    const set = new Set<string>();
    for (const [b, [br, bc]] of position) {
      if (a !== b && Math.abs(ar - br) <= 1 && Math.abs(ac - bc) <= 1.01) set.add(b);
    }
    NEIGHBOURS.set(a, set);
  }
})();

export function keysAdjacent(a: string, b: string): boolean {
  return NEIGHBOURS.get(a)?.has(b) ?? false;
}

const TRANSPOSE_COST = 0.6;
const REPEAT_COST = 0.6;
const FIRST_CHAR_EXTRA = 0.5;

function subCost(a: string, b: string): number {
  if (a === b) return 0;
  return keysAdjacent(a, b) ? 0.5 : 1;
}

/** Weighted distance between two lowercase words. Returns Infinity when it exceeds `limit`. */
export function weightedDistance(a: string, b: string, limit = 2): number {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > limit) return Infinity;
  const d: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const insCost = (word: string, i: number): number => (i > 0 && word[i] === word[i - 1]) || (i + 1 < word.length && word[i] === word[i + 1]) ? REPEAT_COST : 1;
  for (let i = 1; i <= n; i++) d[i]![0] = d[i - 1]![0]! + insCost(a, i - 1) + (i === 1 ? FIRST_CHAR_EXTRA : 0);
  for (let j = 1; j <= m; j++) d[0]![j] = d[0]![j - 1]! + insCost(b, j - 1) + (j === 1 ? FIRST_CHAR_EXTRA : 0);
  for (let i = 1; i <= n; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= m; j++) {
      const extra = i === 1 || j === 1 ? FIRST_CHAR_EXTRA : 0;
      let best = Math.min(
        d[i - 1]![j]! + insCost(a, i - 1) + (i === 1 ? FIRST_CHAR_EXTRA : 0),
        d[i]![j - 1]! + insCost(b, j - 1) + (j === 1 ? FIRST_CHAR_EXTRA : 0),
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : subCost(a[i - 1]!, b[j - 1]!) + extra),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2]![j - 2]! + TRANSPOSE_COST + (i === 2 ? FIRST_CHAR_EXTRA : 0));
      }
      d[i]![j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > limit + 1) return Infinity;
  }
  const result = d[n]![m]!;
  return result > limit ? Infinity : result;
}

/** Consonant skeleton ("user" -> "usr", "message" -> "msg"). Used to resolve vowel-less abbreviations. */
export function skeleton(word: string): string {
  const stripped = word[0] + word.slice(1).replace(/[aeiou]/g, '');
  let out = '';
  for (const ch of stripped) if (ch !== out[out.length - 1]) out += ch;
  return out;
}
