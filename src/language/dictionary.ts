/**
 * Built-in dictionary: words from this repository's own text (generated), plus the curated common-English
 * and technical lists in vocabulary.ts. Frequency acts as a prior when several corrections are possible.
 */
import { skeleton, weightedDistance } from './editDistance.js';
import { CANONICAL_CASING, CURATED_COMMON, CURATED_TECH } from './vocabulary.js';
import { CODEBASE_WORDS } from './wordlist.generated.js';

const CURATED_BASE_FREQUENCY = 60;

export interface DictionaryCandidate {
  word: string;
  distance: number;
  frequency: number;
}

export class Dictionary {
  private readonly freq = new Map<string, number>();
  private readonly byLength = new Map<number, string[]>();
  private readonly bySkeleton = new Map<string, string[]>();

  constructor(entries: Iterable<[string, number]>) {
    for (const [word, count] of entries) this.add(word, count);
  }

  add(word: string, count = CURATED_BASE_FREQUENCY): void {
    const w = word.toLowerCase();
    if (!/^[a-z][a-z']*$/.test(w)) return;
    const existing = this.freq.get(w);
    if (existing !== undefined) { this.freq.set(w, Math.max(existing, count)); return; }
    this.freq.set(w, count);
    const bucket = this.byLength.get(w.length) ?? [];
    bucket.push(w);
    this.byLength.set(w.length, bucket);
    if (w.length >= 3 && !w.includes("'")) {
      const key = skeleton(w);
      const list = this.bySkeleton.get(key) ?? [];
      list.push(w);
      this.bySkeleton.set(key, list);
    }
  }

  get size(): number { return this.freq.size; }
  has(word: string): boolean { return this.freq.has(word.toLowerCase()); }
  frequency(word: string): number { return this.freq.get(word.toLowerCase()) ?? 0; }

  /** True for a dictionary word or a regular inflection of one (users, created, running, happily, ...). */
  knows(word: string): boolean {
    const w = word.toLowerCase();
    if (this.freq.has(w)) return true;
    if (w.length < 4) return false;
    const stems: string[] = [];
    const strip = (suffix: string, replacement = '') => { if (w.length > suffix.length + 2 && w.endsWith(suffix)) stems.push(w.slice(0, -suffix.length) + replacement); };
    strip('s'); strip('es'); strip('ies', 'y'); strip('ed'); strip('d'); strip('ied', 'y'); strip('ing'); strip('ing', 'e');
    strip('ly'); strip('er'); strip('ers'); strip('r'); strip('est'); strip('ment'); strip('ments'); strip('ness'); strip('able'); strip('ability', 'able');
    strip('tion', 'te'); strip('ation'); strip('ations'); strip('ion'); strip('ions'); strip('al'); strip('ally'); strip('ize'); strip('ise'); strip('izing');
    strip("'s"); strip('ful'); strip('less'); strip('ity'); strip('ive'); strip('ant');
    for (const stem of [...stems]) {
      // Doubled final consonant (running -> run, stopped -> stop).
      if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) stems.push(stem.slice(0, -1));
    }
    for (const prefix of ['re', 'un', 'pre', 'non', 'multi', 'sub', 'auto', 'dis', 'mis', 'over', 'under', 'inter', 'co']) {
      if (w.startsWith(prefix) && w.length > prefix.length + 3) {
        const rest = w.slice(prefix.length);
        stems.push(rest);
        if (rest.endsWith('s') || rest.endsWith('ed') || rest.endsWith('ing')) stems.push(rest.replace(/(s|ed|ing)$/, ''));
      }
    }
    return stems.some((stem) => stem.length >= 3 && this.freq.has(stem));
  }

  /** Words within the weighted edit-distance limit, best first. */
  candidates(word: string, limit = 2): DictionaryCandidate[] {
    const w = word.toLowerCase();
    const out: DictionaryCandidate[] = [];
    for (let length = w.length - 2; length <= w.length + 2; length++) {
      for (const candidate of this.byLength.get(length) ?? []) {
        if (candidate.includes("'")) continue;
        const distance = weightedDistance(w, candidate, limit);
        if (distance <= limit) out.push({ word: candidate, distance, frequency: this.freq.get(candidate) ?? 0 });
      }
    }
    return out;
  }

  /** Dictionary words with the same consonant skeleton (used for vowel-less abbreviations such as "usr"). */
  bySkeletonOf(word: string): string[] {
    return this.bySkeleton.get(skeleton(word.toLowerCase())) ?? [];
  }
}

let shared: Dictionary | undefined;

/** The shared built-in dictionary (built once, lazily). */
export function defaultDictionary(): Dictionary {
  if (shared) return shared;
  const dictionary = new Dictionary([]);
  for (const pair of CODEBASE_WORDS.split(' ')) {
    const [word, count] = pair.split(':');
    if (word && count) dictionary.add(word, Number(count) || 1);
  }
  for (const word of CURATED_COMMON.split(/\s+/)) if (word) dictionary.add(word);
  for (const word of CURATED_TECH.split(/\s+/)) if (word) dictionary.add(word);
  for (const key of Object.keys(CANONICAL_CASING)) dictionary.add(key);
  shared = dictionary;
  return dictionary;
}
