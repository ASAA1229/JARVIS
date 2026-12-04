/**
 * Helpers shared by the vector store adapters: host policy, a small JSON-over-HTTP client with no
 * SDK dependency, and (de)serialisation of chunks into flat payloads with encrypted bodies.
 */
import { isIP } from 'node:net';
import { ContentCipher } from '../cipher.js';
import { RagError, matchesFilter, type ChunkFilter, type ChunkMeta, type ChunkRecord, type ScoredRecord, type SourceType } from '../types.js';

/** True for loopback, private LAN, link-local, and single-label / .local style hostnames. */
export function isSelfHostedHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const kind = isIP(host);
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (kind === 6) return host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80');
  return !host.includes('.') || /\.(local|lan|internal|home\.arpa)$/.test(host);
}

export function assertSelfHostedUrl(raw: string, label: string, allowRemote = false): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new RagError(`${label}: URL is invalid.`, 'invalid_config'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new RagError(`${label}: URL must be http(s) without credentials.`, 'invalid_config');
  if (!allowRemote && !isSelfHostedHost(url.hostname)) {
    throw new RagError(`${label}: host must be loopback or self-hosted (private network). Public hosts are refused.`, 'invalid_config');
  }
  return url;
}

export interface HttpClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  label: string;
  allowRemote?: boolean;
}

export class HttpJson {
  readonly base: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: HttpClientOptions) {
    const url = assertSelfHostedUrl(options.baseUrl, options.label, options.allowRemote);
    this.base = url.origin + url.pathname.replace(/\/$/, '');
    this.headers = { 'Content-Type': 'application/json', Accept: 'application/json', ...(options.headers ?? {}) };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async request(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; json: any }> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.base + path, {
        method, headers: this.headers, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new RagError(`${this.options.label}: not reachable (${error instanceof Error ? error.message : 'network error'}).`, 'adapter_unreachable');
    }
    const text = await response.text();
    if (text.length > 64 * 1024 * 1024) throw new RagError(`${this.options.label}: response too large.`, 'adapter_error');
    let json: any;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 200) }; }
    if (!response.ok && !okStatuses.includes(response.status)) {
      throw new RagError(`${this.options.label}: HTTP ${response.status} ${String(json?.status?.error ?? json?.error?.message ?? json?.message ?? json?.error ?? '').slice(0, 200)}`.trim(), 'adapter_error');
    }
    return { status: response.status, json };
  }
}

/** Flat payload (primitives only) shared by Qdrant, Chroma, Weaviate, Milvus and Pinecone. */
export type Payload = Record<string, string | number>;

export function toPayload(record: ChunkRecord, cipher: ContentCipher | undefined): Payload {
  const m = record.meta;
  const payload: Payload = {
    documentId: record.documentId, chunkId: record.id, ordinal: record.ordinal,
    content: cipher ? cipher.encrypt(record.content) : record.content,
    source: m.source, type: m.type, date: m.date, collection: m.collection, approval: m.approval, totalChunks: m.totalChunks,
  };
  if (m.project) payload.project = m.project;
  if (m.path) payload.path = m.path;
  if (m.author) payload.author = m.author;
  if (m.aclOwner) payload.aclOwner = m.aclOwner;
  if (m.title) payload.title = m.title;
  if (m.section) payload.section = m.section;
  if (m.page !== undefined) payload.page = m.page;
  return payload;
}

export function fromPayload(raw: Record<string, unknown>, cipher: ContentCipher | undefined): ChunkRecord {
  const str = (k: string): string | undefined => (typeof raw[k] === 'string' && raw[k] !== '' ? raw[k] as string : undefined);
  const num = (k: string): number | undefined => (typeof raw[k] === 'number' ? raw[k] as number : undefined);
  const content = String(raw.content ?? '');
  const meta: ChunkMeta = {
    source: str('source') ?? '', type: (str('type') ?? 'file') as SourceType, date: num('date') ?? 0,
    collection: str('collection') ?? '', approval: str('approval') === 'approved' ? 'approved' : 'pending', totalChunks: num('totalChunks') ?? 1,
    project: str('project'), path: str('path'), author: str('author'), aclOwner: str('aclOwner'), title: str('title'), section: str('section'), page: num('page'),
  };
  return { id: String(raw.chunkId ?? ''), documentId: String(raw.documentId ?? ''), ordinal: num('ordinal') ?? 0, content: cipher ? cipher.decrypt(content) : content, meta };
}

/** Common base: collection-wise fan-out + client-side post filtering for adapters with equality-only filters. */
export abstract class RemoteStoreBase {
  abstract readonly id: string;
  readonly requiresVectors = true;
  protected dim: number | undefined;
  protected ready = false;

  constructor(protected readonly cipher: ContentCipher | undefined) {}

  protected abstract ensure(dim: number): Promise<void>;
  protected abstract queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]>;
  protected abstract scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]>;

  protected async ensureReady(dim: number | undefined): Promise<void> {
    if (this.ready) {
      if (dim !== undefined && this.dim !== undefined && dim !== this.dim) throw new RagError(`Vector dimension ${dim} does not match the collection dimension ${this.dim}.`, 'dimension_mismatch');
      return;
    }
    if (dim === undefined) throw new RagError('Vector dimension is required to prepare the remote collection.', 'dimension_required');
    await this.ensure(dim);
    this.dim = dim; this.ready = true;
  }

  async init(dim?: number): Promise<void> { if (dim !== undefined) await this.ensureReady(dim); }

  async query(vector: number[], filter: ChunkFilter, k: number): Promise<ScoredRecord[]> {
    await this.ensureReady(vector.length);
    const groups = filter.collections?.length ? filter.collections : [undefined];
    const over = Math.min(500, Math.max(k * 3, 30));
    const results: ScoredRecord[] = [];
    for (const collection of groups) results.push(...await this.queryNative(vector, collection, over));
    return results.filter((r) => matchesFilter(r.record.meta, r.record.documentId, filter)).sort((a, b) => b.score - a.score).slice(0, k);
  }

  async scan(filter: ChunkFilter, limit: number): Promise<ChunkRecord[]> {
    if (!this.ready) { try { await this.probe(); } catch { return []; } }
    const groups = filter.collections?.length ? filter.collections : [undefined];
    const out: ChunkRecord[] = [];
    for (const collection of groups) {
      for (const record of await this.scanNative(collection, limit)) {
        if (matchesFilter(record.meta, record.documentId, filter)) out.push(record);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /** Adapters override to attach to an existing collection without knowing the dimension. */
  protected async probe(): Promise<void> { throw new RagError('Collection not prepared.', 'not_ready'); }

  async count(filter?: ChunkFilter): Promise<number> { return (await this.scan(filter ?? {}, 100_000)).length; }
  async close(): Promise<void> { /* HTTP adapters hold no connections */ }
}
