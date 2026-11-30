/**
 * Intent-preserving auto-correction (E3:D4.23).
 *
 * correct() is pure and synchronous. It fixes typos, informal spellings and abbreviations, restores known
 * casing (AI, Ollama) and capitalises sentence starts. It never touches code spans, quoted text, URLs, paths,
 * identifiers (camelCase, snake_case), numbers, acronyms, proper nouns mid-sentence, or any word whose best
 * correction is below the confidence threshold: those are reported as "did you mean" suggestions instead.
 */
import { Dictionary, defaultDictionary } from './dictionary.js';
import { weightedDistance } from './editDistance.js';
import type { CorrectionFeedback } from './feedback.js';
import { ABBREVIATIONS, CANONICAL_CASING } from './vocabulary.js';

export interface TermLookup {
  /** The approved term a word (a term or one of its synonyms) refers to, for this project context. */
  resolve(word: string, project?: string): { term: string } | undefined;
  /** Approved single-word terms usable as correction targets. */
  words(project?: string): string[];
}

export interface CorrectContext {
  /** Approved terminology; takes precedence over the built-in dictionary. */
  terms?: TermLookup;
  project?: string;
  feedback?: CorrectionFeedback;
  /** Minimum confidence to apply a change. Default 0.7. */
  threshold?: number;
  /** Capitalise sentence starts. Default true. */
  capitalize?: boolean;
  /** Extra words to treat as known. */
  extraWords?: Iterable<string>;
  dictionary?: Dictionary;
}

export type ChangeReason = 'spelling' | 'abbreviation' | 'casing' | 'capitalization' | 'terminology' | 'learned' | 'llm';

export interface Change {
  from: string;
  to: string;
  confidence: number;
  reason: ChangeReason;
  /** Offset of `from` in the input text. */
  start: number;
}

export interface Suggestion {
  word: string;
  start: number;
  alternatives: Array<{ to: string; confidence: number }>;
}

export interface CorrectionResult {
  corrected: string;
  changes: Change[];
  /** Lowest confidence among applied changes, or 1 when nothing changed. */
  confidence: number;
  /** Low-confidence "did you mean" alternatives that were NOT applied. */
  suggestions: Suggestion[];
}

export const DEFAULT_THRESHOLD = 0.7;
const SUGGESTION_FLOOR = 0.4;

const PROTECTED = new RegExp([
  '```[\\s\\S]*?```', // fenced code
  '`[^`\\n]*`', // inline code
  '<\\/?[A-Za-z][^>\\n]*>', // html tags
  '(?:https?|ftp|file|ssh|git):\\/\\/[^\\s<>"\'`)]+', // URLs
  'www\\.[^\\s<>"\'`)]+',
  '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+', // emails
  '"[^"\\n]*"', '\\u201c[^\\u201d\\n]*\\u201d', // double-quoted text
  "(?<![A-Za-z0-9])'[^'\\n]{1,200}'(?![A-Za-z0-9])", '\\u2018[^\\u2019\\n]*\\u2019', // single-quoted text
  '(?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.{1,2}[\\\\/])[^\\s"\'`]*', // anchored paths
  '[^\\s"\'`]*[\\\\/][^\\s"\'`]+', // anything slash-joined (paths, and/or)
  '(?<![\\w-])--?[A-Za-z][\\w-]*', // CLI flags
].join('|'), 'g');

const WORD = /[A-Za-z0-9_][A-Za-z0-9_'’]*/g;

function matchCase(original: string, replacement: string): string {
  if (!replacement) return replacement;
  if (CANONICAL_CASING[replacement.toLowerCase()] && replacement === replacement.toLowerCase()) return CANONICAL_CASING[replacement.toLowerCase()]!;
  if (original[0] && original[0] === original[0].toUpperCase() && original[0] !== original[0].toLowerCase()) {
    return replacement[0]!.toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function isSentenceGap(gap: string): boolean {
  return /[.!?]["')\]]*\s+$/.test(gap);
}

interface Piece { text: string; protectedSpan: boolean }

function split(text: string): Piece[] {
  const pieces: Piece[] = [];
  let last = 0;
  for (const match of text.matchAll(PROTECTED)) {
    const index = match.index ?? 0;
    if (index > last) pieces.push({ text: text.slice(last, index), protectedSpan: false });
    pieces.push({ text: match[0], protectedSpan: true });
    last = index + match[0].length;
  }
  if (last < text.length) pieces.push({ text: text.slice(last), protectedSpan: false });
  return pieces;
}

interface Analysis { to: string; confidence: number; reason: ChangeReason; alternatives: Array<{ to: string; confidence: number }> }

export function correct(text: string, ctx: CorrectContext = {}): CorrectionResult {
  const threshold = ctx.threshold ?? DEFAULT_THRESHOLD;
  const capitalize = ctx.capitalize ?? true;
  const dictionary = ctx.dictionary ?? defaultDictionary();
  const extra = new Set<string>();
  for (const word of ctx.extraWords ?? []) extra.add(word.toLowerCase());
  const termWords = ctx.terms ? ctx.terms.words(ctx.project) : [];

  const known = (lw: string): boolean =>
    dictionary.knows(lw) || extra.has(lw) || Boolean(ctx.terms?.resolve(lw, ctx.project)) || Boolean(ctx.feedback?.isKept(lw));

  const analyse = (word: string, lw: string): Analysis | undefined => {
    const alternatives: Array<{ to: string; confidence: number }> = [];
    const finish = (to: string, confidence: number, reason: ChangeReason): Analysis => ({ to, confidence, reason, alternatives });

    // 1. Learned from the owner's accepted corrections.
    const learned = ctx.feedback?.preferred(lw);
    if (learned && !ctx.feedback!.isRejected(lw, learned.to)) return finish(learned.to, Math.min(0.97, 0.8 + 0.05 * learned.count), 'learned');

    // 2. Informal abbreviations.
    const abbreviation = ABBREVIATIONS[lw];
    if (abbreviation && !ctx.feedback?.isRejected(lw, abbreviation.to)) return finish(abbreviation.to, abbreviation.confidence, 'abbreviation');
    if (lw.length < 3) return undefined;

    // 3. Vowel-less abbreviations ("msgs", "usr"): the unique dictionary word with the same consonant skeleton.
    const candidates: Array<{ to: string; confidence: number; score: number; reason: ChangeReason }> = [];
    if (!/[aeiou]/.test(lw)) {
      const matches = dictionary.bySkeletonOf(lw).sort((a, b) => dictionary.frequency(b) - dictionary.frequency(a));
      matches.forEach((m, i) => candidates.push({ to: m, confidence: matches.length === 1 ? 0.85 : i === 0 ? 0.76 : 0.5, score: -1 - i, reason: 'abbreviation' }));
    }

    // 4. Edit distance against approved terminology (precedence) and the dictionary.
    const limit = lw.length <= 3 ? 1 : lw.length === 4 ? 1.5 : 2;
    const scored: Array<{ to: string; d: number; score: number; reason: ChangeReason }> = [];
    for (const term of termWords) {
      const d = weightedDistance(lw, term.toLowerCase(), limit);
      if (d <= limit) scored.push({ to: term, d, score: d - 1.2, reason: 'terminology' });
    }
    for (const c of dictionary.candidates(lw, limit)) {
      scored.push({ to: c.word, d: c.distance, score: c.distance - 0.1 * Math.min(5, Math.log10(c.frequency + 1)), reason: 'spelling' });
    }
    scored.sort((a, b) => a.score - b.score);
    scored.forEach((entry, index) => {
      const next = scored[index + 1] ?? scored[index - 1] ?? undefined;
      const gap = next ? Math.abs(next.score - entry.score) : 2;
      let confidence = 1 - 0.28 * entry.d;
      if (lw.length <= 3) confidence -= 0.25; else if (lw.length === 4) confidence -= 0.1; else if (lw.length >= 7) confidence += 0.08;
      if (index === 0) { if (gap < 0.25) confidence -= 0.2; else if (gap >= 0.75) confidence += 0.05; } else confidence -= 0.15;
      if (entry.reason === 'terminology') confidence += 0.1;
      confidence += Math.min(0.25, 0.1 * (ctx.feedback?.acceptedCount(lw, entry.to) ?? 0));
      candidates.push({ to: entry.to, confidence: Math.max(0, Math.min(0.97, confidence)), score: entry.score, reason: entry.reason });
    });

    const viable = candidates
      .filter((c) => !ctx.feedback?.isRejected(lw, c.to))
      .sort((a, b) => b.confidence - a.confidence || a.score - b.score);
    const seen = new Set<string>();
    for (const c of viable) {
      if (seen.has(c.to) || c.confidence < SUGGESTION_FLOOR) continue;
      seen.add(c.to);
      alternatives.push({ to: c.reason === 'terminology' ? c.to : matchCase(word, c.to), confidence: Math.round(c.confidence * 100) / 100 });
      if (alternatives.length >= 3) break;
    }
    const best = viable[0];
    if (!best) return undefined;
    return finish(best.to, best.confidence, best.reason);
  };

  const changes: Change[] = [];
  const suggestions: Suggestion[] = [];
  let out = '';
  let offset = 0;
  let sentenceStart = true;

  for (const piece of split(text)) {
    if (piece.protectedSpan) { out += piece.text; offset += piece.text.length; sentenceStart = false; continue; }
    let cursor = 0;
    const source = piece.text;
    for (const match of source.matchAll(WORD)) {
      const word = match[0];
      const index = match.index ?? 0;
      const gap = source.slice(cursor, index);
      out += gap;
      cursor = index + word.length;
      if (index > 0 || gap) { if (isSentenceGap(gap)) sentenceStart = true; }
      const before = source[index - 1] ?? '';
      const after = source[index + word.length] ?? '';
      const afterNext = source[index + word.length + 1] ?? '';
      const start = offset + index;
      const lw = word.toLowerCase();
      const isPlain = /^[A-Za-z]+(?:['’][A-Za-z]+)?$/.test(word);
      const looksIdentifier = !isPlain || /[a-z][A-Z]/.test(word) || /^[A-Z]{2,}$/.test(word)
        || /[$@#\\/]/.test(before) || (before === '.' && /[A-Za-z0-9]/.test(source[index - 2] ?? '')) || (after === '.' && /[A-Za-z0-9_]/.test(afterNext)) || after === '(' || (before === '-' && /[A-Za-z0-9]/.test(source[index - 2] ?? ''));
      if (looksIdentifier) { out += word; sentenceStart = false; continue; }

      let final = word;
      let reason: ChangeReason | undefined;
      let confidence = 1;
      const midSentenceProper = !sentenceStart && word[0] !== word[0]!.toLowerCase() && word.slice(1) === word.slice(1).toLowerCase() && word.length > 1;
      if (!midSentenceProper) {
        if (known(lw) && !ctx.feedback?.preferred(lw)) {
          const canonical = CANONICAL_CASING[lw];
          const termForm = ctx.terms?.resolve(lw, ctx.project)?.term;
          const wanted = canonical ?? (termForm && termForm !== termForm.toLowerCase() && termForm.toLowerCase() === lw ? termForm : undefined);
          if (wanted && wanted !== word) { final = wanted; reason = canonical ? 'casing' : 'terminology'; confidence = 0.95; }
        } else {
          const analysis = analyse(word, lw);
          if (analysis && analysis.confidence >= threshold) {
            final = analysis.reason === 'terminology' ? analysis.to : matchCase(word, analysis.to);
            reason = analysis.reason;
            confidence = Math.round(analysis.confidence * 100) / 100;
          } else if (analysis && analysis.alternatives.length) {
            suggestions.push({ word, start, alternatives: analysis.alternatives });
          }
        }
      }
      if (capitalize && sentenceStart && final[0] !== final[0]!.toUpperCase() && final[0] === final[0]!.toLowerCase()) {
        final = final[0]!.toUpperCase() + final.slice(1);
        reason ??= 'capitalization';
        if (reason === 'capitalization') confidence = 0.95;
      }
      if (final !== word) changes.push({ from: word, to: final, confidence, reason: reason ?? 'spelling', start });
      out += final;
      sentenceStart = false;
    }
    const tail = source.slice(cursor);
    out += tail;
    if (isSentenceGap(tail) || (cursor === 0 && isSentenceGap(source))) sentenceStart = true;
    offset += piece.text.length;
  }

  return {
    corrected: out,
    changes,
    confidence: changes.length ? Math.min(...changes.map((c) => c.confidence)) : 1,
    suggestions,
  };
}

export interface LanguageModel {
  /** Returns the model's text. Implementations must be local-only (see llm.ts). */
  complete(messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, options?: { json?: boolean; temperature?: number; maxTokens?: number }, signal?: AbortSignal): Promise<string>;
}

const LLM_MAX_CHARS = 280;

/**
 * Deterministic correction first; only when it left ambiguous words (did-you-mean suggestions) on a short
 * text does it ask the local model for a second opinion. The model's answer is accepted only if it changes
 * exactly the ambiguous words, each to one of the offered alternatives or a close edit of the original.
 */
export async function correctWithSecondOpinion(text: string, ctx: CorrectContext, llm: LanguageModel | undefined, signal?: AbortSignal): Promise<CorrectionResult> {
  const base = correct(text, ctx);
  if (!llm || !base.suggestions.length || text.length > LLM_MAX_CHARS) return base;
  try {
    const reply = await llm.complete([
      { role: 'system', content: 'You fix spelling mistakes only. Reply with the corrected sentence and nothing else. Keep the meaning, wording and punctuation. Do not add or remove words.' },
      { role: 'user', content: base.corrected },
    ], { temperature: 0, maxTokens: 200 }, signal);
    const proposed = reply.trim().replace(/^["'`]+|["'`]+$/g, '');
    const original = base.corrected.split(/(\s+)/);
    const answer = proposed.split(/(\s+)/);
    if (original.length !== answer.length) return base;
    const targets = new Map(base.suggestions.map((s) => [s.word.toLowerCase(), s]));
    let result = '';
    const extraChanges: Change[] = [];
    let cursor = 0;
    for (let i = 0; i < original.length; i++) {
      const was = original[i]!;
      const now = answer[i]!;
      const bare = was.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
      const suggestion = targets.get(bare.toLowerCase());
      const nowBare = now.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
      if (was !== now && suggestion && nowBare && now.replace(nowBare, '') === was.replace(bare, '')
        && (suggestion.alternatives.some((a) => a.to.toLowerCase() === nowBare.toLowerCase()) || weightedDistance(bare.toLowerCase(), nowBare.toLowerCase(), 2) <= 2)) {
        result += now;
        extraChanges.push({ from: bare, to: nowBare, confidence: 0.75, reason: 'llm', start: text.indexOf(bare, cursor) });
      } else {
        result += was;
      }
      cursor += was.length;
    }
    if (!extraChanges.length) return base;
    const applied = new Set(extraChanges.map((c) => c.from.toLowerCase()));
    return {
      corrected: result,
      changes: [...base.changes, ...extraChanges],
      confidence: Math.min(base.confidence, 0.75),
      suggestions: base.suggestions.filter((s) => !applied.has(s.word.toLowerCase())),
    };
  } catch {
    return base;
  }
}
