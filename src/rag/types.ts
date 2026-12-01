/**
 * Shared types for the JARVIS advanced RAG layer (src/rag).
 *
 * Content never leaves the machine by default: embeddings come from loopback Ollama, the default
 * vector store is a local SQLite file, and every chunk body is encrypted at rest with the owner token.
 */

export type SourceType = 'file' | 'conversation' | 'episode' | 'project-doc' | 'http-api' | 'sql' | 'legacy' | 'text';

export type ApprovalStatus = 'approved' | 'pending';

/** Filterable metadata kept next to every chunk (never encrypted, so it can be filtered natively). */
export interface ChunkMeta {
  /** Display source, e.g. a file name or "episode-ab12". */
  source: string;
  type: SourceType;
  project?: string | undefined;
  /** Relative or logical path of the origin. */
  path?: string | undefined;
  /** Epoch milliseconds of the document date. */
  date: number;
  author?: string | undefined;
  collection: string;
  /** Snapshot of the collection approval at ingest time; the live gate is the collection registry. */
  approval: ApprovalStatus;
  /** Owner device that may see this chunk; empty means every owner session. */
  aclOwner?: string | undefined;
  title?: string | undefined;
  section?: string | undefined;
  page?: number | undefined;
  totalChunks: number;
}

export interface ChunkRecord {
  id: string;
  documentId: string;
  ordinal: number;
  content: string;
  meta: ChunkMeta;
  /** Absent when embeddings were unavailable at ingest time (local store only). */
  vector?: number[] | undefined;
}

export interface ScoredRecord { record: ChunkRecord; score: number }

export interface ChunkFilter {
  collections?: string[] | undefined;
  types?: SourceType[] | undefined;
  projects?: string[] | undefined;
  sources?: string[] | undefined;
  documentIds?: string[] | undefined;
  aclOwner?: string | undefined;
  /** Inclusive epoch-ms bounds on meta.date. */
  dateFrom?: number | undefined;
  dateTo?: number | undefined;
}

/** Contract every vector store adapter implements (local SQLite and the HTTP adapters). */
export interface VectorStore {
  readonly id: string;
  /** True when a chunk cannot be stored without an embedding (all remote vector databases). */
  readonly requiresVectors: boolean;
  /** Prepare the backing collection/table; dim is the embedding dimension when known. */
  init(dim?: number): Promise<void>;
  upsert(records: ChunkRecord[]): Promise<void>;
  deleteDocument(documentId: string): Promise<void>;
  /** Cosine-similarity search restricted by the filter. Chunks without vectors are never returned. */
  query(vector: number[], filter: ChunkFilter, k: number): Promise<ScoredRecord[]>;
  /** Candidate listing (with content, no vectors) for keyword scoring and reindexing. */
  scan(filter: ChunkFilter, limit: number): Promise<ChunkRecord[]>;
  count(filter?: ChunkFilter): Promise<number>;
  /** Remove every chunk (used by reindex when the embedding model changes). */
  clear(): Promise<void>;
  health(): Promise<{ ok: boolean; detail: string }>;
  close(): Promise<void>;
}

export interface Citation {
  /** 1-based number used inline as [n]. */
  n: number;
  source: string;
  title?: string | undefined;
  page?: number | undefined;
  section?: string | undefined;
  /** 1-based chunk position within the document. */
  chunk: number;
  totalChunks: number;
  documentId: string;
  collection: string;
  path?: string | undefined;
}

export interface ScoreBreakdown {
  bm25: number;
  bm25Rank?: number | undefined;
  vector: number;
  vectorRank?: number | undefined;
  fused: number;
  recency: number;
  final: number;
}

export interface RankedChunk {
  id: string;
  documentId: string;
  content: string;
  score: number;
  citation: Citation;
  scores: ScoreBreakdown;
  meta: ChunkMeta;
  /** True when the body was shortened to fit the token budget. */
  compressed?: boolean | undefined;
}

export interface RetrieveOptions {
  filters?: ChunkFilter | undefined;
  k?: number | undefined;
  /** Restrict to these collections (still intersected with the approved set). */
  sources?: string[] | undefined;
  /** Token budget for the returned context; chunks are compressed to fit. */
  maxTokens?: number | undefined;
  mmr?: boolean | { lambda: number } | undefined;
  /** Recency boost: weight 0..1 and half life in days. */
  recency?: boolean | { weight?: number; halfLifeDays?: number } | undefined;
}

export interface RetrievalDebug {
  mode: 'hybrid' | 'keyword-only';
  reason?: string | undefined;
  embeddingModel?: string | undefined;
  approvedCollections: string[];
  candidates: number;
  vectorHits: number;
  bm25Hits: number;
}

export interface RetrievalResult { chunks: RankedChunk[]; debug: RetrievalDebug }

/** Minimal interface for pipeline integration. */
export interface RagRetriever {
  retrieve(query: string, options?: RetrieveOptions): Promise<RankedChunk[]>;
}

export class RagError extends Error {
  constructor(message: string, readonly code: string = 'rag_error') { super(message); this.name = 'RagError'; }
}

export function matchesFilter(meta: ChunkMeta, documentId: string, filter: ChunkFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.collections && !filter.collections.includes(meta.collection)) return false;
  if (filter.types && !filter.types.includes(meta.type)) return false;
  if (filter.projects && (!meta.project || !filter.projects.includes(meta.project))) return false;
  if (filter.sources && !filter.sources.includes(meta.source)) return false;
  if (filter.documentIds && !filter.documentIds.includes(documentId)) return false;
  if (filter.aclOwner !== undefined && meta.aclOwner && meta.aclOwner !== filter.aclOwner) return false;
  if (filter.dateFrom !== undefined && meta.date < filter.dateFrom) return false;
  if (filter.dateTo !== undefined && meta.date > filter.dateTo) return false;
  return true;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0; let na = 0; let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { const x = a[i]!; const y = b[i]!; dot += x * y; na += x * x; nb += y * y; }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}
