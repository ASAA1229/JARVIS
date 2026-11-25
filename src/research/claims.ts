/**
 * Claim extraction, cross-source comparison, conflict and outdated-statement detection.
 * Deterministic and local: no model is involved, so the evidence analysis is reproducible.
 */
import type { Sensitivity } from './types.js';

const STOPWORDS = new Set(('a an the and or but if then else of to in on at by for with from as is are was were be been being this that these those it its into than so such not no ' +
  'can could may might will would shall should do does did has have had which who whom whose what when where why how also more most other some any each both either neither over under about after before').split(' '));
const NEGATION = /\b(?:not|no|never|cannot|can't|won't|isn't|aren't|doesn't|don't|didn't|without|removed|deprecated|unsupported|disabled|no longer)\b/i;
const DAY_MS = 86_400_000;

export function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9.+#\s-]/g, ' ').split(/\s+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, '')).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function stem(token: string): string {
  if (/^\d/.test(token)) return token;
  return token.replace(/(?:ing|edly|ed|es|s)$/, '');
}

export function contentTokens(text: string): Set<string> {
  return new Set(tokenize(text).map(stem).filter((t) => t.length > 1));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Fraction of the query's content tokens present in the text (0..1). */
export function overlap(query: string, text: string): number {
  const q = contentTokens(query);
  if (!q.size) return 0;
  const t = contentTokens(text);
  let hit = 0;
  for (const token of q) if (t.has(token)) hit += 1;
  return hit / q.size;
}

export function extractNumbers(text: string): string[] {
  const found = text.match(/\b\d+(?:\.\d+)*(?:%|\b)/g) ?? [];
  return [...new Set(found.map((n) => n.replace(/%$/, '')))];
}

export function extractYears(text: string): number[] {
  return [...new Set((text.match(/\b(?:19|20)\d{2}\b/g) ?? []).map(Number))];
}

export interface Claim {
  id: string;
  sourceId: string;
  text: string;
  tokens: Set<string>;
  numbers: string[];
  negated: boolean;
  /** Query overlap 0..1, used to pick the most relevant claims per source. */
  relevance: number;
}

export interface SerializableClaim { id: string; sourceId: string; text: string; relevance: number }

const MAX_CLAIMS_PER_SOURCE = 6;

export function splitSentences(text: string): string[] {
  return text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/).map((s) => s.trim())
    .filter((s) => { const words = s.split(' ').length; return words >= 5 && words <= 70; });
}

export function extractClaims(sourceId: string, text: string, query: string): Claim[] {
  const claims = splitSentences(text).map((sentence, index): Claim => ({
    id: `${sourceId}.c${index + 1}`,
    sourceId,
    text: sentence.slice(0, 500),
    tokens: contentTokens(sentence),
    numbers: extractNumbers(sentence),
    negated: NEGATION.test(sentence),
    relevance: overlap(query, sentence),
  }));
  return claims.filter((c) => c.relevance > 0).sort((a, b) => b.relevance - a.relevance).slice(0, MAX_CLAIMS_PER_SOURCE);
}

export type ConflictKind = 'numeric' | 'polarity';

export interface Conflict {
  kind: ConflictKind;
  a: SerializableClaim;
  b: SerializableClaim;
  detail: string;
  /** When dates are known and one side is clearly newer, the older claim is flagged as possibly superseded. */
  possiblySupersededSourceId?: string;
}

export interface Agreement { a: string; b: string; similarity: number }

export interface ComparisonResult {
  conflicts: Conflict[];
  agreements: Agreement[];
}

const RELATED_THRESHOLD = 0.4;
const MIN_SHARED_TOKENS = 3;

const brief = (c: Claim): SerializableClaim => ({ id: c.id, sourceId: c.sourceId, text: c.text, relevance: c.relevance });

function sharedCount(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n += 1;
  return n;
}

/** Compare claims across different sources. */
export function compareClaims(claims: Claim[], dates: Map<string, number | undefined> = new Map()): ComparisonResult {
  const conflicts: Conflict[] = [];
  const agreements: Agreement[] = [];
  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i]!;
      const b = claims[j]!;
      if (a.sourceId === b.sourceId) continue;
      const similarity = jaccard(a.tokens, b.tokens);
      if (similarity < RELATED_THRESHOLD || sharedCount(a.tokens, b.tokens) < MIN_SHARED_TOKENS) continue;
      let kind: ConflictKind | undefined;
      let detail = '';
      const aOnly = a.numbers.filter((n) => !b.numbers.includes(n));
      const bOnly = b.numbers.filter((n) => !a.numbers.includes(n));
      if (a.numbers.length && b.numbers.length && aOnly.length && bOnly.length && !a.numbers.some((n) => b.numbers.includes(n))) {
        kind = 'numeric';
        detail = `different figures: ${aOnly.slice(0, 3).join(', ')} vs ${bOnly.slice(0, 3).join(', ')}`;
      } else if (a.negated !== b.negated) {
        kind = 'polarity';
        detail = 'one source states it, the other negates or withdraws it';
      }
      if (!kind) { agreements.push({ a: a.id, b: b.id, similarity }); continue; }
      const conflict: Conflict = { kind, a: brief(a), b: brief(b), detail };
      const da = dates.get(a.sourceId);
      const db = dates.get(b.sourceId);
      if (da !== undefined && db !== undefined && Math.abs(da - db) > 180 * DAY_MS) {
        conflict.possiblySupersededSourceId = da < db ? a.sourceId : b.sourceId;
      }
      conflicts.push(conflict);
    }
  }
  return { conflicts, agreements };
}

/** Topic sensitivity from the query text: how quickly its facts go stale. */
export function topicSensitivity(query: string, keywords: { high: string[]; low: string[] }): Sensitivity {
  const q = query.toLowerCase();
  if (keywords.high.some((k) => new RegExp(`(?:^|[^a-z])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z])`).test(q))) return 'high';
  if (keywords.low.some((k) => q.includes(k))) return 'low';
  return 'medium';
}

export interface FreshnessResult {
  /** 0..1 */
  value: number;
  ageDays?: number;
  outdated: boolean;
  note: string;
}

/**
 * Freshness: full marks inside the window for the topic's sensitivity, decaying linearly to 0 at three windows.
 * A source with no date is not assumed fresh: it gets a cautious 0.4 and is not flagged outdated.
 */
export function freshness(dateIso: string | undefined, windowDays: number, now: number): FreshnessResult {
  const time = dateIso ? Date.parse(dateIso) : NaN;
  if (Number.isNaN(time)) return { value: 0.4, outdated: false, note: 'no publication or update date; treated cautiously' };
  const ageDays = Math.max(0, Math.round((now - time) / DAY_MS));
  if (ageDays <= windowDays) return { value: 1, ageDays, outdated: false, note: `${ageDays} days old, inside the ${windowDays}-day window` };
  const value = Math.max(0, 1 - (ageDays - windowDays) / (2 * windowDays));
  return { value, ageDays, outdated: true, note: `${ageDays} days old, outside the ${windowDays}-day window for this topic` };
}

/** A claim that cites an old year on a time-sensitive topic ("as of 2019"). */
export function staleYearMention(text: string, now: number, windowDays: number): number | undefined {
  const currentYear = new Date(now).getUTCFullYear();
  const maxAgeYears = Math.max(1, Math.round(windowDays / 365));
  const years = extractYears(text);
  if (!years.length) return undefined;
  const newest = Math.max(...years);
  return currentYear - newest > maxAgeYears ? newest : undefined;
}
