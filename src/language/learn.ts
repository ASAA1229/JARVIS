/**
 * Pure term-candidate extractors for the terminology engine. They only PROPOSE: results go to
 * TerminologyStore.ingest(), which stores them as pending until the owner approves.
 */
import type { TermInput } from './terminology.js';

const STOP = new Set(['of', 'and', 'the', 'for', 'to', 'in', 'on', 'a', 'an', 'with', 'by', 'or']);
const MAX_TEXT = 200_000;

function words(value: string): string[] {
  return value.split(/[\s/&-]+/).filter(Boolean);
}

/** Does `acronym` equal the initials of the expansion words (ignoring small connecting words)? */
export function initialsMatch(acronym: string, expansion: string): boolean {
  const parts = words(expansion);
  const strict = parts.filter((w) => !STOP.has(w.toLowerCase())).map((w) => w[0]!.toLowerCase()).join('');
  const loose = parts.map((w) => w[0]!.toLowerCase()).join('');
  const a = acronym.toLowerCase().replace(/[^a-z0-9]/g, '');
  return a.length >= 2 && (a === strict || a === loose);
}

function titleCase(value: string): string {
  return value.split(/\s+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
}

function stripCode(text: string): string {
  return text.slice(0, MAX_TEXT).replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export interface ExtractOptions {
  source: string;
  scope?: TermInput['scope'];
  project?: string;
}

function make(term: string, expansion: string, example: string, options: ExtractOptions, synonyms: string[] = []): TermInput {
  const scope = options.scope ?? (options.project ? 'project' : 'user');
  return {
    term, expansion, synonyms, scope, ...(scope === 'project' && options.project ? { project: options.project } : {}),
    examples: [example.trim().slice(0, 200)], source: options.source,
  };
}

const DEFINITION = /\b([A-Z][A-Za-z0-9]{1,11})\s*(?:=|:=|=>|->|→|\bmeans\b|\bstands for\b|\bis short for\b|\bis shorthand for\b|\bis an acronym for\b)\s*([A-Za-z][A-Za-z0-9 &/'-]{2,70}?)(?=[.,;:!?)\n]|\s+(?:and|but|which|where|that|so)\b|$)/g;
const PAREN_ACRONYM = /\(\s*([A-Z][A-Za-z0-9]{1,11})\s*\)/g;
const ACRONYM_PAREN = /\b([A-Z][A-Z0-9]{1,11})\s*\(\s*([A-Za-z][A-Za-z0-9 &/'-]{3,70}?)\s*\)/g;

/** Definitions in free text: "X = Y", "X means Y", "Employee Management System (EMS)", "EMS (Employee Management System)". */
export function extractFromText(text: string, options: ExtractOptions): TermInput[] {
  const source = stripCode(text);
  const found = new Map<string, TermInput>();
  const keep = (input: TermInput) => { const key = `${input.term.toLowerCase()}=${input.expansion.toLowerCase()}`; if (!found.has(key)) found.set(key, input); };

  for (const m of source.matchAll(DEFINITION)) {
    const term = m[1]!;
    const expansion = m[2]!.trim();
    const wordCount = words(expansion).length;
    const acronym = /^[A-Z][A-Z0-9]{1,11}$/.test(term);
    // "x = y + 1" style code is rejected: expansions are plain words, and either several words or matching initials.
    if (!/^[A-Za-z]/.test(expansion) || /[=+*<>{}]/.test(expansion)) continue;
    if (!((acronym && (wordCount >= 2 || initialsMatch(term, expansion))) || (wordCount >= 2 && initialsMatch(term, expansion)) || /\b(means|stands for|short for|shorthand for|acronym for)\b/.test(m[0]))) continue;
    if (expansion.toLowerCase() === term.toLowerCase()) continue;
    keep(make(term, expansion, m[0], options));
  }

  for (const m of source.matchAll(PAREN_ACRONYM)) {
    const acronym = m[1]!;
    const before = source.slice(Math.max(0, (m.index ?? 0) - 120), m.index ?? 0).trimEnd();
    const preceding = before.split(/\s+/).slice(-(acronym.length + 4));
    for (let take = preceding.length; take >= 2; take--) {
      const candidate = preceding.slice(-take).join(' ').replace(/^[^A-Za-z]+/, '');
      if (candidate && !STOP.has(words(candidate)[0]!.toLowerCase()) && initialsMatch(acronym, candidate)) {
        keep(make(acronym, titleCase(candidate), `${candidate} (${acronym})`, options));
        break;
      }
    }
  }

  for (const m of source.matchAll(ACRONYM_PAREN)) {
    if (initialsMatch(m[1]!, m[2]!)) keep(make(m[1]!, titleCase(m[2]!.trim()), m[0], options));
  }
  return [...found.values()];
}

/** User messages of a conversation. Assistant text is never mined. */
export function extractFromConversation(messages: Array<{ role: string; content: string }>, options: Partial<ExtractOptions> = {}): TermInput[] {
  const out: TermInput[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    out.push(...extractFromText(message.content, { source: 'conversation', ...options }));
  }
  out.push(...extractRepeatedNames(messages.filter((m) => m.role === 'user').map((m) => m.content), { source: 'conversation', ...options }));
  return dedupe(out);
}

/** Capitalised names (PascalCase or 2-3 capitalised words) that recur: probable product or project names. */
export function extractRepeatedNames(texts: string[], options: ExtractOptions & { minCount?: number }): TermInput[] {
  const min = options.minCount ?? 3;
  const counts = new Map<string, number>();
  for (const raw of texts) {
    const text = stripCode(raw);
    for (const m of text.matchAll(/(?<![.!?]\s)(?<!^)\b([A-Z][a-z]+(?:[A-Z][a-z0-9]+)+|[A-Z][a-z]{2,}(?: [A-Z][a-z]{2,}){1,2})\b/gm)) {
      counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
    }
  }
  return [...counts.entries()].filter(([, n]) => n >= min).map(([name, n]) => make(name, name, `Seen ${n} times`, options));
}

/** Repository names: "employee-management-system" -> a readable expansion and its initials. */
export function extractFromRepoNames(names: string[], options: Partial<ExtractOptions> = {}): TermInput[] {
  const out: TermInput[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/.test(name)) continue;
    const parts = name.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[-_. ]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const readable = titleCase(parts.join(' '));
    out.push(make(name, readable, `Repository ${name}`, { source: 'repo-name', scope: 'project', project: name, ...options }));
    if (parts.length >= 3 && parts.length <= 6) {
      out.push(make(parts.map((p) => p[0]!).join('').toUpperCase(), readable, `Initials of repository ${name}`, { source: 'repo-name', scope: 'project', project: name, ...options }));
    }
  }
  return out;
}

export interface RegistryEntry { name: string; fullName?: string; aliases?: string[]; description?: string }

/** Organization registry entries (name, full name, aliases). */
export function extractFromRegistry(entries: RegistryEntry[], options: Partial<ExtractOptions> = {}): TermInput[] {
  const out: TermInput[] = [];
  for (const entry of entries) {
    if (!entry.name) continue;
    const expansion = entry.fullName && entry.fullName.toLowerCase() !== entry.name.toLowerCase() ? entry.fullName : entry.description?.split(/[.\n]/)[0] ?? '';
    if (!expansion) continue;
    out.push({ ...make(entry.name, expansion, `Organization registry: ${entry.name}`, { source: 'org-registry', scope: 'org', ...options }, entry.aliases ?? []) });
  }
  return out;
}

export interface EpisodeLike {
  id?: string;
  status?: string;
  episode: { workspace?: string; prompt?: string; assistantSummary?: string };
}

/** Approved episodes only; the project is the workspace folder name. */
export function extractFromEpisodes(episodes: EpisodeLike[]): TermInput[] {
  const out: TermInput[] = [];
  for (const stored of episodes) {
    if (stored.status !== undefined && stored.status !== 'approved') continue;
    const workspace = stored.episode.workspace?.split(/[\\/]/).filter(Boolean).pop();
    const options: ExtractOptions = { source: `episode:${stored.id ?? 'unknown'}`, ...(workspace ? { project: workspace, scope: 'project' as const } : {}) };
    out.push(...extractFromText([stored.episode.prompt, stored.episode.assistantSummary].filter(Boolean).join('\n'), options));
  }
  return dedupe(out);
}

function dedupe(items: TermInput[]): TermInput[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.term.toLowerCase()}=${item.expansion.toLowerCase()}|${item.scope}|${item.project ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
