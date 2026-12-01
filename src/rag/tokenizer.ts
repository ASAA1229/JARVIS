/**
 * Local, dependency-free token counting.
 *
 * Ollama exposes no stable public tokenize endpoint, so the default is a BPE-style approximation:
 * text is split into the pieces a byte-pair tokenizer typically keeps together (words, short digit
 * groups, punctuation, newlines) and each piece is costed by length, then scaled by a per-model-
 * family calibration factor. `OllamaTokenizer.detect()` probes POST /api/tokenize once and, when a
 * server really offers it, `countExact()` uses it; otherwise everything silently stays on the
 * estimator. Chunk sizes and context budgets in src/rag are expressed in these tokens.
 */
import { chunkText } from './chunker.js';

export type ModelFamily = 'llama' | 'qwen' | 'nomic' | 'mistral' | 'gemma' | 'default';

/** Calibration multipliers (measured against typical English + code; 1.0 = GPT-style BPE). */
const FAMILY_FACTOR: Record<ModelFamily, number> = { default: 1, llama: 1, mistral: 1.05, qwen: 0.95, gemma: 0.95, nomic: 1.08 };

export function modelFamily(model?: string): ModelFamily {
  const m = (model ?? '').toLowerCase();
  if (m.includes('llama')) return 'llama';
  if (m.includes('qwen')) return 'qwen';
  if (m.includes('nomic') || m.includes('bert')) return 'nomic';
  if (m.includes('mistral') || m.includes('mixtral')) return 'mistral';
  if (m.includes('gemma')) return 'gemma';
  return 'default';
}

const PIECE = /[\p{L}\p{M}]+|\d+|\n+|[ \t]{2,}|[^\s\p{L}\p{M}\d]+|\s/gu;

function wordTokens(word: string): number {
  // Common short words are one token; longer words split into ~4.5 character sub-words.
  if (/[^\x00-\x7f]/.test(word)) return Math.ceil(word.length / 1.7); // CJK / non-latin: closer to bytes
  if (word.length <= 6) return 1;
  const camel = (word.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+(?![a-z])/g) ?? [word]).length;
  return Math.max(Math.ceil(word.length / 4.5), Math.min(camel, 6));
}

export function countTokens(text: string, model?: string): number {
  if (!text) return 0;
  let total = 0;
  for (const match of text.matchAll(PIECE)) {
    const piece = match[0];
    const c = piece.charCodeAt(0);
    if (/^[\p{L}\p{M}]/u.test(piece)) total += wordTokens(piece);
    else if (c >= 48 && c <= 57) total += Math.ceil(piece.length / 3);
    else if (piece[0] === '\n') total += 1;
    else if (/^[ \t]{2,}$/.test(piece)) total += 1;
    else if (piece === ' ' || piece === '\t' || /^\s$/.test(piece)) total += 0; // a single space merges into the next word
    else total += Math.ceil(piece.length / 2); // punctuation runs: "()", "=>", "{}" are usually merged pairs
  }
  return Math.max(1, Math.round(total * FAMILY_FACTOR[modelFamily(model)]));
}

export interface TokenChunk { text: string; tokens: number; section?: string | undefined; page?: number | undefined }

/** Split off the longest prefix of `text` that fits `size` tokens, at a word boundary. */
function takePrefix(text: string, size: number, model?: string): number {
  let lo = 1; let hi = text.length; let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (countTokens(text.slice(0, mid), model) <= size) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const space = text.lastIndexOf(' ', best);
  return space > best * 0.5 ? space + 1 : best;
}

/** The trailing whole words of `text` that fit within `budget` tokens. */
function tailTokens(text: string, budget: number, model?: string): string {
  const words = text.split(/\s+/);
  let start = words.length;
  while (start > 0 && countTokens(words.slice(start - 1).join(' '), model) <= budget) start--;
  return start >= words.length ? '' : words.slice(start).join(' ');
}

/**
 * Structure-aware chunking sized in TOKENS. Uses the heading/paragraph/code-aware chunker, then
 * guarantees every chunk is at most `size` tokens (oversize pieces are split at word boundaries)
 * and that consecutive chunks of a section overlap by about `overlap` tokens.
 */
export function chunkByTokens(text: string, options: { size?: number; overlap?: number; model?: string; maxChunks?: number } = {}): TokenChunk[] {
  const size = Math.max(32, Math.floor(options.size ?? 300));
  const overlap = Math.min(Math.max(0, Math.floor(options.overlap ?? 40)), Math.floor(size / 3));
  const model = options.model;
  // Characters per token for this text, so the char-based chunker lands near the token target.
  const ratio = Math.min(8, Math.max(1.5, text.length / Math.max(1, countTokens(text, model))));
  const base = chunkText(text, { maxChars: Math.floor(size * ratio * 0.85), overlap: Math.floor(overlap * ratio), ...(options.maxChunks ? { maxChunks: options.maxChunks } : {}) });
  const out: TokenChunk[] = [];
  for (const piece of base) {
    let rest = piece.text;
    while (rest) {
      const tokens = countTokens(rest, model);
      if (tokens <= size) { out.push({ text: rest, tokens, section: piece.section, page: piece.page }); break; }
      const cut = takePrefix(rest, size, model);
      const head = rest.slice(0, cut).trim();
      if (head) out.push({ text: head, tokens: countTokens(head, model), section: piece.section, page: piece.page });
      const remainder = rest.slice(cut).trim();
      // Carry ~overlap tokens of the head into the next piece so a split fact stays retrievable.
      const carry = overlap > 0 && remainder ? tailTokens(head, overlap, model) : '';
      rest = carry && countTokens(carry, model) < size / 2 ? carry + ' ' + remainder : remainder;
    }
  }
  // A heading left alone (its section body did not fit beside it) joins the next chunk when it fits.
  for (let i = out.length - 2; i >= 0; i--) {
    const head = out[i]!; const next = out[i + 1]!;
    if (!/^#{1,6} [^\n]*$/.test(head.text) || head.section !== next.section) continue;
    const merged = head.text + '\n\n' + next.text;
    const tokens = countTokens(merged, model);
    if (tokens <= size) out.splice(i, 2, { text: merged, tokens, section: next.section, page: head.page ?? next.page });
  }
  if (options.maxChunks && out.length > options.maxChunks) throw new Error('Document exceeds the maximum safe chunk count.');
  return out;
}

/** Optional exact counting through a local Ollama tokenize endpoint, when the server offers one. */
export class OllamaTokenizer {
  private supported: boolean | undefined;

  constructor(private readonly baseUrl: string, private readonly model: string, private readonly fetchImpl: typeof fetch = fetch) {
    const u = new URL(baseUrl);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('Tokenizer endpoint must be loopback.');
  }

  async detect(): Promise<boolean> {
    if (this.supported !== undefined) return this.supported;
    try {
      const r = await this.fetchImpl(this.baseUrl + '/api/tokenize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.model, text: 'hello world' }), signal: AbortSignal.timeout(3000), redirect: 'error' });
      const j = r.ok ? await r.json() as { tokens?: unknown } : undefined;
      this.supported = Array.isArray(j?.tokens);
    } catch { this.supported = false; }
    return this.supported;
  }

  /** Exact count when supported, the calibrated estimate otherwise. */
  async countExact(text: string): Promise<number> {
    if (await this.detect()) {
      try {
        const r = await this.fetchImpl(this.baseUrl + '/api/tokenize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.model, text }), signal: AbortSignal.timeout(5000), redirect: 'error' });
        const j = await r.json() as { tokens?: unknown[] };
        if (Array.isArray(j.tokens)) return j.tokens.length;
      } catch { /* fall through */ }
    }
    return countTokens(text, this.model);
  }
}
