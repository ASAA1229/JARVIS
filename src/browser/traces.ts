/**
 * Research traces (E3:D4.21): how an answer was found. The "JARVIS Learn (Browser)" edition records one
 * trace per owner query: the query, the pages read (in order, with the extraction used), the passages
 * actually cited, the response, and the owner's rating/correction. Traces arrive PENDING; only approved
 * traces become reusable "how to answer this kind of query" recipes.
 */
import { createHash } from 'node:crypto';
import type { BrowserAction } from './prompts.js';
import { sanitizeUrl } from './browserStore.js';
import { redactBrowserText } from './redaction.js';

export type TraceStatus = 'pending' | 'approved' | 'rejected';
export type TraceRating = 'good' | 'bad';

export interface TraceSource { order: number; url: string; title: string; extraction: string[]; chars: number; fromSession: boolean }
export interface CitationSpan { source: number; start: number; end: number; quote: string; section?: string }
export interface TraceEpisode {
  schemaVersion: 1;
  source: 'browser';
  startedAt: string;
  action: BrowserAction;
  query: string;
  sources: TraceSource[];
  citations: CitationSpan[];
  response: string;
  rating?: TraceRating;
  correction?: string;
}
export interface StoredTrace { id: string; receivedAt: string; status: TraceStatus; keyId: string; decidedAt?: string; episode: TraceEpisode }

export interface RunSource { url: string; title: string; text: string; headings: string[]; extraction: string[]; fromSession: boolean }
export interface Run { id: string; keyId: string; startedAt: string; action: BrowserAction; query: string; sources: RunSource[]; response: string; at: number }

export const TRACE_LIMITS = { query: 2000, response: 16000, correction: 8000, quote: 300, citations: 30, sources: 12 };
export class TraceValidationError extends Error {}
const clip = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);

/** In-memory record of recent answers so the extension can attach a trace to a run without resending page text. */
export class RunTracker {
  private readonly runs = new Map<string, Run>();
  constructor(private readonly ttlMs = 30 * 60_000, private readonly max = 100) {}
  put(run: Omit<Run, 'at'>, now = Date.now()): void {
    for (const [id, r] of this.runs) if (now - r.at > this.ttlMs) this.runs.delete(id);
    while (this.runs.size >= this.max) this.runs.delete(this.runs.keys().next().value as string);
    this.runs.set(run.id, { ...run, at: now });
  }
  get(id: string, keyId: string, now = Date.now()): Run | undefined {
    const run = this.runs.get(id);
    return run && run.keyId === keyId && now - run.at <= this.ttlMs ? run : undefined;
  }
}

// ---------------- citation spans ----------------

const TOKEN = /[a-z0-9]{4,}/g;
const tokens = (text: string) => new Set(text.toLowerCase().match(TOKEN) ?? []);

function passages(text: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(/[^.!?\n]+[.!?]?/g)) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed.length >= 12) out.push({ start: m.index! + lead, end: m.index! + lead + trimmed.length });
  }
  return out;
}

/** For each [n] marker in the response, find the page passage that best supports the surrounding sentence. */
export function citationSpans(response: string, sources: Array<{ text: string; headings: string[] }>): CitationSpan[] {
  const spans: CitationSpan[] = [];
  const seen = new Set<string>();
  for (const sentence of response.split(/(?<=[.!?])\s+|\n+/)) {
    const refs = [...new Set([...sentence.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])))].filter((n) => n >= 1 && n <= sources.length);
    if (!refs.length) continue;
    const wanted = tokens(sentence.replace(/\[\d{1,2}\]/g, ''));
    if (!wanted.size) continue;
    for (const ref of refs) {
      const source = sources[ref - 1]!;
      let best: { start: number; end: number; score: number } | undefined;
      for (const p of passages(source.text)) {
        const have = tokens(source.text.slice(p.start, p.end));
        let common = 0;
        for (const t of wanted) if (have.has(t)) common += 1;
        const score = common / wanted.size;
        if (score >= 0.25 && (!best || score > best.score)) best = { ...p, score };
      }
      if (!best || seen.has(`${ref}:${best.start}`) || spans.length >= TRACE_LIMITS.citations) continue;
      seen.add(`${ref}:${best.start}`);
      let section: string | undefined;
      let sectionAt = -1;
      for (const heading of source.headings) {
        const at = source.text.indexOf(heading);
        if (at !== -1 && at <= best.start && at > sectionAt) { section = heading; sectionAt = at; }
      }
      spans.push({ source: ref, start: best.start, end: best.end, quote: source.text.slice(best.start, best.end).slice(0, TRACE_LIMITS.quote), ...(section ? { section } : {}) });
    }
  }
  return spans;
}

// ---------------- build / validate ----------------

export function traceId(runId: string): string {
  return createHash('sha256').update('trace:' + runId).digest('hex').slice(0, 32);
}

/** Build the pending trace episode for a run. Everything is bounded and redacted. */
export function buildTrace(run: Run): TraceEpisode {
  const sources = run.sources.slice(0, TRACE_LIMITS.sources);
  return {
    schemaVersion: 1,
    source: 'browser',
    startedAt: run.startedAt,
    action: run.action,
    query: redactBrowserText(clip(run.query, TRACE_LIMITS.query)),
    sources: sources.map((s, index) => ({
      order: index + 1, url: sanitizeUrl(s.url), title: redactBrowserText(clip(s.title, 200)), extraction: s.extraction.slice(0, 8), chars: s.text.length, fromSession: s.fromSession,
    })),
    citations: citationSpans(run.response, sources).map((c) => ({ ...c, quote: redactBrowserText(c.quote), ...(c.section ? { section: redactBrowserText(c.section) } : {}) })),
    response: redactBrowserText(clip(run.response, TRACE_LIMITS.response)),
  };
}

export function validateFeedback(input: Record<string, unknown>): { rating?: TraceRating; correction?: string } {
  const out: { rating?: TraceRating; correction?: string } = {};
  if (input['rating'] !== undefined) {
    if (input['rating'] !== 'good' && input['rating'] !== 'bad') throw new TraceValidationError('rating must be good or bad');
    out.rating = input['rating'];
  }
  if (input['correction'] !== undefined) {
    if (typeof input['correction'] !== 'string' || input['correction'].length > TRACE_LIMITS.correction) throw new TraceValidationError(`correction must be a string up to ${TRACE_LIMITS.correction} characters`);
    const text = redactBrowserText(input['correction'].trim());
    if (text) out.correction = text;
  }
  if (out.rating === undefined && out.correction === undefined) throw new TraceValidationError('Provide a rating and/or a correction');
  return out;
}

// ---------------- recipes ----------------

export interface Recipe {
  id: string;
  label: string;
  intent: string;
  keywords: string[];
  exampleQuery: string;
  usefulSources: Array<{ host: string; extraction: string[]; sections: string[] }>;
  answerShape: { format: 'table' | 'json' | 'steps' | 'bullets' | 'paragraph'; approxChars: number; citations: number; fromCorrection: boolean };
  traces: number;
}

const STOP = new Set('the and for with that this what how why when where who which are was were from about into your you can does did have has had not but all any use using show tell give please page this these those there their them then than'.split(' '));
const INTENTS: Array<[RegExp, string]> = [
  [/^(how|steps?)\b/, 'how'], [/^(what|which)\b/, 'what'], [/^why\b/, 'why'], [/^(when|where|who)\b/, 'fact'],
  [/\b(compare|versus|vs|difference)\b/, 'compare'], [/^(list|find|name)\b/, 'list'], [/^(summari[sz]e|tl;?dr)\b/, 'summarize'], [/^(is|are|can|does|do)\b/, 'yes-no'],
];

export function queryKeywords(query: string): string[] {
  const out: string[] = [];
  for (const t of query.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []) if (!STOP.has(t) && !out.includes(t)) out.push(t);
  return out.slice(0, 6);
}
export function queryIntent(query: string, action: string): string {
  if (action !== 'chat') return action;
  const q = query.trim().toLowerCase();
  return INTENTS.find(([re]) => re.test(q))?.[1] ?? 'other';
}

function shapeOf(text: string): Recipe['answerShape']['format'] {
  const lines = text.split('\n').map((l) => l.trim());
  if (/^```json|^\{/.test(text.trim())) return 'json';
  if (lines.filter((l) => l.includes('|')).length >= 2) return 'table';
  if (lines.filter((l) => /^\d+[.)]\s/.test(l)).length >= 3) return 'steps';
  if (lines.filter((l) => /^[-*•]\s/.test(l)).length >= 3) return 'bullets';
  return 'paragraph';
}
const hostOf = (url: string) => { try { return new URL(url).hostname; } catch { return ''; } };

/** Approved traces rated good (or corrected by the owner) become recipes: query pattern -> useful sources -> answer shape. */
export function deriveRecipes(traces: StoredTrace[]): Recipe[] {
  const groups = new Map<string, Recipe>();
  for (const stored of traces) {
    if (stored.status !== 'approved') continue;
    const e = stored.episode;
    if (e.rating === 'bad' && !e.correction) continue;
    if (!e.query) continue;
    const intent = queryIntent(e.query, e.action);
    const keywords = queryKeywords(e.query);
    if (!keywords.length) continue;
    const key = `${intent}:${[...keywords].sort().slice(0, 4).join(',')}`;
    const cited = new Set(e.citations.map((c) => c.source));
    const useful = e.sources.filter((s) => cited.has(s.order)).map((s) => ({
      host: hostOf(s.url), extraction: s.extraction,
      sections: [...new Set(e.citations.filter((c) => c.source === s.order && c.section).map((c) => c.section!))].slice(0, 5),
    }));
    const answer = e.correction ?? e.response;
    const shape: Recipe['answerShape'] = { format: shapeOf(answer), approxChars: Math.round(answer.length / 100) * 100, citations: e.citations.length, fromCorrection: Boolean(e.correction) };
    const existing = groups.get(key);
    if (existing) {
      existing.traces += 1;
      for (const u of useful) {
        const same = existing.usefulSources.find((x) => x.host === u.host);
        if (same) { same.extraction = [...new Set([...same.extraction, ...u.extraction])]; same.sections = [...new Set([...same.sections, ...u.sections])].slice(0, 8); }
        else existing.usefulSources.push(u);
      }
      if (shape.fromCorrection || !existing.answerShape.fromCorrection) existing.answerShape = shape;
    } else {
      groups.set(key, {
        id: createHash('sha1').update(key).digest('hex').slice(0, 12), label: `recipe:${intent} ${keywords.slice(0, 3).join(' ')}`, intent, keywords,
        exampleQuery: e.query.slice(0, 200), usefulSources: useful, answerShape: shape, traces: 1,
      });
    }
  }
  return [...groups.values()];
}

/** Recipes relevant to a new query (keyword overlap, plus a point for the same intent). */
export function matchRecipes(recipes: Recipe[], query: string, action: string, limit = 2): Recipe[] {
  const keywords = new Set(queryKeywords(query));
  const intent = queryIntent(query, action);
  return recipes.map((r) => {
    const overlap = r.keywords.filter((k) => keywords.has(k)).length;
    return { r, overlap, score: overlap * 2 + (r.intent === intent ? 1 : 0) };
  }).filter((x) => x.overlap >= 1 && x.score >= 3).sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.r);
}
