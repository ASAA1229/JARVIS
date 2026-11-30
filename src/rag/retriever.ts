/**
 * Hybrid retrieval: BM25 (keyword) + vector similarity, fused with reciprocal-rank fusion (RRF),
 * then optional recency boost, MMR diversity, token-budget compression and numbered citations.
 *
 * Gate: only chunks whose collection is currently approved (RagControl.isApproved, which also
 * consults the legacy KnowledgeSourceRegistry when enforcement is on) are ever queried or
 * returned; chunks of pending/unapproved/revoked collections and orphans (no catalogue entry)
 * are dropped both by the store filter and by a second check here.
 *
 * When embeddings are unavailable the retrieval degrades to keyword-only and says so in `debug`.
 */
import { bm25Rank } from './bm25.js';
import type { RagControl } from './control.js';
import type { EmbeddingProvider } from './embeddings.js';
import { estimateTokens, tokenize } from './text.js';
import {
  RagError, type ChunkFilter, type ChunkRecord, type Citation, type RagRetriever, type RankedChunk, type RetrievalDebug,
  type RetrievalResult, type RetrieveOptions, type VectorStore,
} from './types.js';

const RRF_K = 60;
const SCAN_LIMIT = 20_000;
const MAX_K = 50;

export function citationFor(record: ChunkRecord, n: number, title?: string): Citation {
  return {
    n, source: record.meta.source, title: title ?? record.meta.title, page: record.meta.page, section: record.meta.section,
    chunk: record.ordinal + 1, totalChunks: record.meta.totalChunks, documentId: record.documentId, collection: record.meta.collection, path: record.meta.path,
  };
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Extractive compression: keep the sentences that share the most query terms, in original order. */
export function compressText(text: string, query: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const terms = new Set(tokenize(query));
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const scored = sentences.map((s, index) => ({ s, index, score: tokenize(s).filter((t) => terms.has(t)).length }));
  const chosen = new Set<number>();
  let used = 0;
  for (const item of [...scored].sort((a, b) => b.score - a.score || a.index - b.index)) {
    if (used + item.s.length + 1 > maxChars) continue;
    chosen.add(item.index); used += item.s.length + 1;
  }
  if (!chosen.size) return text.slice(0, maxChars).trimEnd() + ' ...';
  const kept = scored.filter((x) => chosen.has(x.index)).map((x) => x.s);
  return kept.join(' ') + (kept.length < sentences.length ? ' ...' : '');
}

export interface RetrieverDeps {
  store: VectorStore;
  embeddings: EmbeddingProvider;
  control: RagControl;
  now?: () => number;
}

interface Candidate {
  record: ChunkRecord;
  bm25: number; bm25Rank?: number; vector: number; vectorRank?: number;
  fused: number; recency: number; final: number;
}

export class HybridRetriever implements RagRetriever {
  constructor(private readonly deps: RetrieverDeps) {}

  async retrieve(query: string, options: RetrieveOptions = {}): Promise<RankedChunk[]> {
    return (await this.retrieveDetailed(query, options)).chunks;
  }

  async retrieveDetailed(query: string, options: RetrieveOptions = {}): Promise<RetrievalResult> {
    const { store, embeddings, control } = this.deps;
    const q = typeof query === 'string' ? query.trim() : '';
    if (!q || q.length > 2000) throw new RagError('Search query must contain 1-2000 characters.', 'invalid_input');
    const k = Math.max(1, Math.min(Math.floor(options.k ?? 5), MAX_K));
    const approved = control.approvedCollections();
    const requested = options.sources ?? options.filters?.collections;
    const collections = requested ? approved.filter((c) => requested.includes(c)) : approved;
    const debug: RetrievalDebug = { mode: 'keyword-only', approvedCollections: collections, candidates: 0, vectorHits: 0, bm25Hits: 0 };
    if (!collections.length) return { chunks: [], debug: { ...debug, reason: 'No approved collection matches this request.' } };
    const filter: ChunkFilter = { ...(options.filters ?? {}), collections };
    const pool = Math.min(200, Math.max(k * 4, 30));

    // --- vector side (optional) ---
    const vectorRanks = new Map<string, { rank: number; score: number; record: ChunkRecord }>();
    try {
      const vectors = await embeddings.embed([q], undefined, 'query');
      if (vectors?.[0]) {
        const hits = await store.query(vectors[0], filter, pool);
        hits.forEach((hit, index) => vectorRanks.set(hit.record.id, { rank: index + 1, score: hit.score, record: hit.record }));
        debug.mode = 'hybrid'; debug.embeddingModel = embeddings.model; debug.vectorHits = hits.length;
      } else {
        debug.reason = (await embeddings.status()).reason ?? 'Embeddings are unavailable; keyword-only search.';
      }
    } catch (error) {
      debug.reason = (error instanceof Error ? error.message : 'Vector search failed') + ' Falling back to keyword-only search.';
    }

    // --- keyword side ---
    const scanned = await store.scan(filter, SCAN_LIMIT);
    const byId = new Map<string, ChunkRecord>(scanned.map((r) => [r.id, r]));
    for (const v of vectorRanks.values()) if (!byId.has(v.record.id)) byId.set(v.record.id, v.record);
    const records = [...byId.values()];
    const bm = bm25Rank(q, records.map((r) => (r.meta.title ? r.meta.title + '\n' : '') + (r.meta.section ? r.meta.section + '\n' : '') + r.content));
    debug.bm25Hits = bm.length; debug.candidates = records.length;

    const candidates = new Map<string, Candidate>();
    const get = (record: ChunkRecord): Candidate => {
      let c = candidates.get(record.id);
      if (!c) { c = { record, bm25: 0, vector: 0, fused: 0, recency: 0, final: 0 }; candidates.set(record.id, c); }
      return c;
    };
    bm.slice(0, pool).forEach((hit, index) => { const c = get(records[hit.index]!); c.bm25 = hit.score; c.bm25Rank = index + 1; });
    for (const v of vectorRanks.values()) { const c = get(v.record); c.vector = v.score; c.vectorRank = v.rank; }

    // --- fusion + recency ---
    const hybrid = debug.mode === 'hybrid';
    const maxRrf = (hybrid ? 2 : 1) / (RRF_K + 1);
    const recency = options.recency === undefined || options.recency === false ? undefined
      : { weight: 0.2, halfLifeDays: 180, ...(typeof options.recency === 'object' ? options.recency : {}) };
    const now = (this.deps.now ?? Date.now)();
    for (const c of candidates.values()) {
      c.fused = ((c.bm25Rank ? 1 / (RRF_K + c.bm25Rank) : 0) + (c.vectorRank ? 1 / (RRF_K + c.vectorRank) : 0)) / maxRrf;
      if (recency) {
        const ageDays = Math.max(0, (now - c.record.meta.date) / 86_400_000);
        c.recency = Math.pow(0.5, ageDays / Math.max(1, recency.halfLifeDays));
      }
      c.final = c.fused * (1 + (recency ? recency.weight * c.recency : 0));
    }

    // --- gate (second line of defence) ---
    let ranked = [...candidates.values()]
      .filter((c) => collections.includes(c.record.meta.collection) && control.isApproved(c.record.meta.collection) && control.getDocument(c.record.documentId))
      .sort((a, b) => b.final - a.final);

    // --- MMR ---
    const useMmr = options.mmr !== false;
    const lambda = typeof options.mmr === 'object' ? options.mmr.lambda : 0.7;
    let selected: Candidate[];
    if (useMmr && ranked.length > 1) {
      const tokenSets = new Map(ranked.map((c) => [c.record.id, new Set(tokenize(c.record.content))]));
      const top = ranked[0]!.final || 1;
      selected = [];
      const rest = ranked.slice(0, pool);
      while (selected.length < k && rest.length) {
        let bestIndex = 0; let bestScore = -Infinity;
        rest.forEach((c, index) => {
          const redundancy = selected.reduce((m, s) => Math.max(m, jaccard(tokenSets.get(c.record.id)!, tokenSets.get(s.record.id)!)), 0);
          const score = lambda * (c.final / top) - (1 - lambda) * redundancy;
          if (score > bestScore) { bestScore = score; bestIndex = index; }
        });
        selected.push(rest.splice(bestIndex, 1)[0]!);
      }
    } else selected = ranked.slice(0, k);
    ranked = selected;

    // --- budget compression + citations ---
    const chunks: RankedChunk[] = [];
    let remaining = options.maxTokens !== undefined ? Math.max(0, Math.floor(options.maxTokens)) : Infinity;
    for (const c of ranked) {
      let content = c.record.content;
      let compressed = false;
      if (remaining !== Infinity) {
        const tokens = estimateTokens(content);
        if (tokens > remaining) {
          if (remaining < 30) break;
          content = compressText(content, q, Math.max(40, Math.floor(remaining * (content.length / Math.max(1, tokens)))));
          compressed = true;
        }
        remaining -= estimateTokens(content);
      }
      const n = chunks.length + 1;
      chunks.push({
        id: c.record.id, documentId: c.record.documentId, content, score: c.final, meta: c.record.meta,
        citation: citationFor(c.record, n, control.getDocument(c.record.documentId)?.title),
        scores: { bm25: c.bm25, bm25Rank: c.bm25Rank, vector: c.vector, vectorRank: c.vectorRank, fused: c.fused, recency: c.recency, final: c.final },
        ...(compressed ? { compressed } : {}),
      });
    }
    return { chunks, debug };
  }
}
