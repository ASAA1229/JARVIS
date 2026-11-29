/**
 * Terminology engine (E3:D4.23): the owner's vocabulary of terms, acronyms and product names.
 *
 * Terms learned automatically are only ever PENDING. Lookups, expansion and correction use APPROVED terms
 * only, so nothing the system guessed influences interpretation until the owner approves it. Persistence is a
 * slot; in the server it is an EncryptedJsonFile keyed by the owner token.
 */
import { randomBytes } from 'node:crypto';
import type { PersistentSlot } from './feedback.js';
import type { TermLookup } from './corrector.js';

export type TermScope = 'user' | 'project' | 'org';
export type TermStatus = 'pending' | 'approved';

export interface Term {
  id: string;
  term: string;
  expansion: string;
  synonyms: string[];
  scope: TermScope;
  project?: string;
  examples: string[];
  source: string;
  status: TermStatus;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface TermInput {
  term: string;
  expansion: string;
  synonyms?: string[];
  scope?: TermScope;
  project?: string;
  examples?: string[];
  source?: string;
}

export interface TermContext { project?: string }

export interface TermFilter { status?: TermStatus; scope?: TermScope; project?: string; query?: string }

export interface Annotation {
  start: number;
  end: number;
  matched: string;
  term: string;
  expansion: string;
  scope: TermScope;
  project?: string;
  termId: string;
  viaSynonym: boolean;
}

export interface ExpandResult {
  text: string;
  /** The text with "(expansion)" inserted after the first occurrence of each term. */
  expanded: string;
  annotations: Annotation[];
}

export interface TermFile {
  version: 1;
  terms: Term[];
  /** Keys of candidates the owner rejected, so learning does not propose them again. */
  rejected: string[];
  undo: Array<{ token: string; ids: string[]; at: number }>;
}

export const MAX_TERMS = 5000;
export const UNDO_WINDOW_MS = 30 * 60 * 1000;
const MAX_FIELD = 200;
const MAX_EXPANSION = 400;
const SCOPE_RANK: Record<TermScope, number> = { project: 3, user: 2, org: 1 };

export class TermError extends Error {}

const clean = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const norm = (value: string): string => value.toLowerCase();
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isAcronym = (term: string): boolean => /^[A-Z][A-Z0-9]{1,11}$/.test(term);

function candidateKey(term: string, expansion: string, scope: TermScope, project?: string): string {
  return `${norm(term)}=${norm(expansion)}|${scope}|${norm(project ?? '')}`;
}

export class TerminologyStore implements TermLookup {
  private data: TermFile = { version: 1, terms: [], rejected: [], undo: [] };
  private readonly now: () => number;

  constructor(private readonly slot?: PersistentSlot<TermFile>, now: () => number = Date.now) {
    this.now = now;
    const stored = slot?.read();
    if (stored?.version === 1 && Array.isArray(stored.terms)) {
      this.data = { version: 1, terms: stored.terms, rejected: stored.rejected ?? [], undo: stored.undo ?? [] };
    }
  }

  private save(): void {
    const cutoff = this.now() - UNDO_WINDOW_MS;
    this.data.undo = this.data.undo.filter((entry) => entry.at >= cutoff).slice(-5);
    if (this.data.rejected.length > 5000) this.data.rejected = this.data.rejected.slice(-4000);
    this.slot?.write(this.data);
  }

  private sanitise(input: TermInput): Omit<Term, 'id' | 'status' | 'usageCount' | 'createdAt' | 'updatedAt'> {
    const term = clean(input.term, MAX_FIELD);
    const expansion = clean(input.expansion, MAX_EXPANSION);
    if (!term || !expansion) throw new TermError('A term and an expansion are required.');
    const scope = input.scope ?? 'user';
    if (!['user', 'project', 'org'].includes(scope)) throw new TermError('scope must be user, project or org.');
    const project = clean(input.project, MAX_FIELD) || undefined;
    if (scope === 'project' && !project) throw new TermError('A project-scoped term needs a project.');
    const synonyms = [...new Set((input.synonyms ?? []).map((s) => clean(s, MAX_FIELD)).filter((s) => s && norm(s) !== norm(term)))].slice(0, 20);
    const examples = (input.examples ?? []).map((e) => clean(e, 300)).filter(Boolean).slice(0, 5);
    return { term, expansion, synonyms, scope, ...(project ? { project } : {}), examples, source: clean(input.source, 80) || 'manual' };
  }

  // ---- CRUD ----

  list(filter: TermFilter = {}): Term[] {
    const query = filter.query ? norm(filter.query) : '';
    return this.data.terms
      .filter((t) => (!filter.status || t.status === filter.status)
        && (!filter.scope || t.scope === filter.scope)
        && (!filter.project || norm(t.project ?? '') === norm(filter.project))
        && (!query || norm(t.term).includes(query) || norm(t.expansion).includes(query) || t.synonyms.some((s) => norm(s).includes(query))))
      .map((t) => structuredClone(t));
  }

  get(id: string): Term | undefined {
    const found = this.data.terms.find((t) => t.id === id);
    return found ? structuredClone(found) : undefined;
  }

  /** Owner-entered term: approved immediately (the owner is the approver). Pass status 'pending' to queue it. */
  add(input: TermInput, status: TermStatus = 'approved'): Term {
    if (this.data.terms.length >= MAX_TERMS) throw new TermError('Too many terms; remove some first.');
    const fields = this.sanitise(input);
    const duplicate = this.data.terms.find((t) => candidateKey(t.term, t.expansion, t.scope, t.project) === candidateKey(fields.term, fields.expansion, fields.scope, fields.project));
    if (duplicate) throw new TermError('That term already exists in this scope.');
    const stamp = this.now();
    const term: Term = { id: randomBytes(8).toString('hex'), ...fields, status, usageCount: 0, createdAt: stamp, updatedAt: stamp };
    this.data.terms.push(term);
    this.data.rejected = this.data.rejected.filter((key) => key !== candidateKey(term.term, term.expansion, term.scope, term.project));
    this.save();
    return structuredClone(term);
  }

  update(id: string, patch: Partial<TermInput>): Term {
    const existing = this.data.terms.find((t) => t.id === id);
    if (!existing) throw new TermError('Term not found.');
    const merged = this.sanitise({
      term: patch.term ?? existing.term, expansion: patch.expansion ?? existing.expansion, synonyms: patch.synonyms ?? existing.synonyms,
      scope: patch.scope ?? existing.scope, project: patch.project !== undefined ? patch.project : existing.project,
      examples: patch.examples ?? existing.examples, source: existing.source,
    });
    Object.assign(existing, merged, { updatedAt: this.now() });
    if (!merged.project) delete existing.project;
    this.save();
    return structuredClone(existing);
  }

  remove(id: string): boolean {
    const before = this.data.terms.length;
    this.data.terms = this.data.terms.filter((t) => t.id !== id);
    if (this.data.terms.length === before) return false;
    this.save();
    return true;
  }

  // ---- approval ----

  approve(id: string): Term {
    const term = this.data.terms.find((t) => t.id === id);
    if (!term) throw new TermError('Term not found.');
    term.status = 'approved';
    term.updatedAt = this.now();
    this.save();
    return structuredClone(term);
  }

  /** Rejecting a pending candidate removes it and remembers it so learning does not suggest it again. */
  reject(id: string): boolean {
    const term = this.data.terms.find((t) => t.id === id);
    if (!term) return false;
    this.data.rejected.push(candidateKey(term.term, term.expansion, term.scope, term.project));
    this.data.terms = this.data.terms.filter((t) => t.id !== id);
    this.save();
    return true;
  }

  /** Approve every pending term (optionally filtered). The undo token reverts exactly this batch. */
  approveAll(filter: Pick<TermFilter, 'scope' | 'project'> = {}): { approved: number; undoToken: string } {
    const ids: string[] = [];
    for (const term of this.data.terms) {
      if (term.status !== 'pending') continue;
      if (filter.scope && term.scope !== filter.scope) continue;
      if (filter.project && norm(term.project ?? '') !== norm(filter.project)) continue;
      term.status = 'approved';
      term.updatedAt = this.now();
      ids.push(term.id);
    }
    const undoToken = randomBytes(12).toString('hex');
    if (ids.length) this.data.undo.push({ token: undoToken, ids, at: this.now() });
    this.save();
    return { approved: ids.length, undoToken };
  }

  /** Put the batch back to pending. Fails after the undo window or for an unknown token. */
  undo(token: string): { reverted: number } {
    const entry = this.data.undo.find((u) => u.token === token);
    if (!entry || this.now() - entry.at > UNDO_WINDOW_MS) throw new TermError('Undo token is unknown or expired.');
    let reverted = 0;
    for (const term of this.data.terms) {
      if (entry.ids.includes(term.id) && term.status === 'approved') { term.status = 'pending'; term.updatedAt = this.now(); reverted++; }
    }
    this.data.undo = this.data.undo.filter((u) => u.token !== token);
    this.save();
    return { reverted };
  }

  // ---- learning ----

  /** Add learned candidates as PENDING. Known/rejected ones are skipped; repeats bump the usage count. */
  ingest(candidates: TermInput[]): { added: number; skipped: number } {
    let added = 0;
    let skipped = 0;
    for (const candidate of candidates) {
      let fields: ReturnType<TerminologyStore['sanitise']>;
      try { fields = this.sanitise(candidate); } catch { skipped++; continue; }
      const key = candidateKey(fields.term, fields.expansion, fields.scope, fields.project);
      if (this.data.rejected.includes(key)) { skipped++; continue; }
      const existing = this.data.terms.find((t) => candidateKey(t.term, t.expansion, t.scope, t.project) === key);
      if (existing) {
        existing.usageCount++;
        for (const example of fields.examples) if (!existing.examples.includes(example) && existing.examples.length < 5) existing.examples.push(example);
        skipped++;
        continue;
      }
      if (this.data.terms.length >= MAX_TERMS) { skipped++; continue; }
      const stamp = this.now();
      this.data.terms.push({ id: randomBytes(8).toString('hex'), ...fields, status: 'pending', usageCount: 1, createdAt: stamp, updatedAt: stamp });
      added++;
    }
    if (added || skipped) this.save();
    return { added, skipped };
  }

  // ---- interpretation (approved terms only) ----

  private approvedMatches(word: string, project: string | undefined, caseSensitive = false): Array<{ term: Term; viaSynonym: boolean }> {
    const w = caseSensitive ? word : norm(word);
    const p = project ? norm(project) : undefined;
    const out: Array<{ term: Term; viaSynonym: boolean }> = [];
    for (const term of this.data.terms) {
      if (term.status !== 'approved') continue;
      if (term.scope === 'project' && norm(term.project ?? '') !== p) continue;
      const same = (candidate: string) => (caseSensitive ? candidate === w : norm(candidate) === w);
      if (same(term.term)) out.push({ term, viaSynonym: false });
      else if (term.synonyms.some(same)) out.push({ term, viaSynonym: true });
    }
    return out.sort((a, b) => SCOPE_RANK[b.term.scope] - SCOPE_RANK[a.term.scope] || b.term.usageCount - a.term.usageCount);
  }

  /** The best approved term for this word in this context (project-scoped beats user beats org). */
  lookup(word: string, ctx: TermContext = {}): { term: Term; viaSynonym: boolean; alternatives: Term[] } | undefined {
    const matches = this.approvedMatches(clean(word, MAX_FIELD), ctx.project);
    const best = matches[0];
    if (!best) return undefined;
    return { term: structuredClone(best.term), viaSynonym: best.viaSynonym, alternatives: matches.slice(1).filter((m) => norm(m.term.expansion) !== norm(best.term.expansion)).map((m) => structuredClone(m.term)) };
  }

  resolve(word: string, project?: string): { term: string } | undefined {
    const match = this.approvedMatches(word, project)[0];
    return match ? { term: match.term.term } : undefined;
  }

  words(project?: string): string[] {
    const p = project ? norm(project) : undefined;
    const out = new Set<string>();
    for (const term of this.data.terms) {
      if (term.status !== 'approved' || (term.scope === 'project' && norm(term.project ?? '') !== p)) continue;
      for (const candidate of [term.term, ...term.synonyms]) if (/^[A-Za-z][A-Za-z0-9]*$/.test(candidate)) out.add(candidate);
    }
    return [...out];
  }

  /** Find approved terms (and synonyms, single or multi-word) in text and annotate them with their expansion. */
  expand(text: string, ctx: TermContext = {}, options: { record?: boolean } = {}): ExpandResult {
    const p = ctx.project ? norm(ctx.project) : undefined;
    const forms = new Map<string, Array<{ term: Term; viaSynonym: boolean }>>();
    for (const term of this.data.terms) {
      if (term.status !== 'approved' || norm(term.expansion) === norm(term.term)) continue;
      if (term.scope === 'project' && norm(term.project ?? '') !== p) continue;
      for (const [form, viaSynonym] of [[term.term, false], ...term.synonyms.map((s) => [s, true] as const)] as Array<[string, boolean]>) {
        const list = forms.get(form) ?? [];
        list.push({ term, viaSynonym });
        forms.set(form, list);
      }
    }
    if (!forms.size) return { text, expanded: text, annotations: [] };
    const alternation = [...forms.keys()].sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
    const pattern = new RegExp(`(?<![\\w])(?:${alternation})(?![\\w])`, 'gi');
    const masked = [...text.matchAll(/`[^`\n]*`|https?:\/\/\S+/g)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const);
    const annotations: Annotation[] = [];
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (masked.some(([from, to]) => start >= from && start < to)) continue;
      const form = [...forms.keys()].find((key) => norm(key) === norm(match[0]));
      const entries = form ? forms.get(form) : undefined;
      if (!entries) continue;
      // Acronyms are case-sensitive ("EMS" the term, not "ems" the word).
      const usable = entries.filter((e) => !(isAcronym(e.term.term) && !e.viaSynonym) || match[0] === e.term.term);
      if (!usable.length) continue;
      const ranked = [...usable].sort((a, b) => SCOPE_RANK[b.term.scope] - SCOPE_RANK[a.term.scope] || b.term.usageCount - a.term.usageCount);
      const best = ranked[0]!;
      annotations.push({
        start, end: start + match[0].length, matched: match[0], term: best.term.term, expansion: best.term.expansion, scope: best.term.scope,
        ...(best.term.project ? { project: best.term.project } : {}), termId: best.term.id, viaSynonym: best.viaSynonym,
      });
    }
    let expanded = '';
    let cursor = 0;
    const seen = new Set<string>();
    for (const a of annotations) {
      if (seen.has(a.termId)) continue;
      seen.add(a.termId);
      expanded += text.slice(cursor, a.end) + ` (${a.expansion})`;
      cursor = a.end;
    }
    expanded += text.slice(cursor);
    if (options.record) {
      for (const id of seen) { const t = this.data.terms.find((x) => x.id === id); if (t) t.usageCount++; }
      if (seen.size) this.save();
    }
    return { text, expanded, annotations };
  }
}
