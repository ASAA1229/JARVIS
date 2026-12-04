/**
 * Pinecone adapter (REST, no SDK).
 *
 * Pinecone is a CLOUD service that costs money and receives chunk metadata and vectors off this
 * machine (chunk bodies stay AES-GCM encrypted). It is therefore DISABLED by default and the
 * constructor refuses to build unless the explicit paid-provider flag
 * JARVIS_RAG_PINECONE_PAID=1 is set (a zero-cost deployment never reaches the network).
 * The index must already exist; JARVIS_RAG_PINECONE_HOST is its data-plane host URL.
 */
import { ContentCipher } from '../cipher.js';
import { RagError, type ChunkFilter, type ChunkRecord, type ScoredRecord, type VectorStore } from '../types.js';
import { fromPayload, HttpJson, RemoteStoreBase, toPayload } from './common.js';

export interface PineconeOptions {
  host: string;
  apiKey: string;
  /** Must be true: the owner has accepted that this adapter costs money and uses a cloud service. */
  paidProviderEnabled: boolean;
  namespace?: string | undefined;
  cipher?: ContentCipher | undefined;
  fetchImpl?: typeof fetch;
}

export function pineconePaidFlag(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JARVIS_RAG_PINECONE_PAID === '1';
}

export class PineconeStore extends RemoteStoreBase implements VectorStore {
  readonly id = 'pinecone';
  private readonly http: HttpJson;
  private readonly ns: string;

  constructor(options: PineconeOptions) {
    super(options.cipher);
    if (options.paidProviderEnabled !== true) {
      throw new RagError('Pinecone is a paid cloud provider and is disabled. Set JARVIS_RAG_PINECONE_PAID=1 only after the owner approves the cost.', 'paid_provider_disabled');
    }
    if (!options.apiKey) throw new RagError('Pinecone needs JARVIS_RAG_PINECONE_API_KEY.', 'invalid_config');
    if (!options.cipher) throw new RagError('Pinecone requires content encryption (owner token) so chunk text never leaves the machine in clear.', 'invalid_config');
    this.http = new HttpJson({
      baseUrl: options.host, label: 'Pinecone', allowRemote: true, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      headers: { 'Api-Key': options.apiKey, 'X-Pinecone-API-Version': '2025-01' },
    });
    this.ns = options.namespace ?? 'jarvis';
  }

  protected async ensure(_dim: number): Promise<void> {
    const { json } = await this.http.request('POST', '/describe_index_stats', {});
    if (typeof json.dimension === 'number' && json.dimension !== _dim) throw new RagError(`Pinecone index dimension ${json.dimension} does not match ${_dim}.`, 'dimension_mismatch');
  }

  protected override async probe(): Promise<void> {
    const { json } = await this.http.request('POST', '/describe_index_stats', {});
    if (typeof json.dimension === 'number') this.dim = json.dimension;
    this.ready = true;
  }

  private filter(collection: string | undefined, documentId?: string): Record<string, unknown> | undefined {
    const f: Record<string, unknown> = {};
    if (collection) f.collection = { $eq: collection };
    if (documentId) f.documentId = { $eq: documentId };
    return Object.keys(f).length ? f : undefined;
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    if (!records.length) return;
    if (records.some((r) => !r.vector)) throw new Error('Pinecone requires an embedding for every chunk.');
    await this.ensureReady(records[0]!.vector!.length);
    for (let i = 0; i < records.length; i += 50) {
      await this.http.request('POST', '/vectors/upsert', {
        namespace: this.ns, vectors: records.slice(i, i + 50).map((r) => ({ id: r.id, values: r.vector, metadata: toPayload(r, this.cipher) })),
      });
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (!this.ready) { try { await this.probe(); } catch { return; } }
    if (!this.dim) return;
    const ids = (await this.rawQuery(new Array(this.dim).fill(1), this.filter(undefined, documentId), 1000)).map((m) => m.id);
    if (ids.length) await this.http.request('POST', '/vectors/delete', { namespace: this.ns, ids });
  }

  private async rawQuery(vector: number[], filter: Record<string, unknown> | undefined, topK: number): Promise<Array<{ id: string; score: number; metadata: Record<string, unknown> }>> {
    const { json } = await this.http.request('POST', '/query', {
      namespace: this.ns, vector, topK: Math.min(topK, 10_000), includeMetadata: true, includeValues: false, ...(filter ? { filter } : {}),
    });
    return (json.matches ?? []).map((m: any) => ({ id: String(m.id), score: Number(m.score), metadata: m.metadata ?? {} }));
  }

  protected async queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]> {
    return (await this.rawQuery(vector, this.filter(collection), k)).map((m) => ({ record: fromPayload(m.metadata, this.cipher), score: m.score }));
  }

  /** Pinecone has no scroll API: scanning is a filtered query with a constant vector, capped at 10k. */
  protected async scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]> {
    if (!this.dim) return [];
    return (await this.rawQuery(new Array(this.dim).fill(1), this.filter(collection), limit)).map((m) => fromPayload(m.metadata, this.cipher));
  }

  override async count(filter?: ChunkFilter): Promise<number> {
    if (!this.ready) { try { await this.probe(); } catch { return 0; } }
    if (filter && Object.keys(filter).length) return super.count(filter);
    const { json } = await this.http.request('POST', '/describe_index_stats', {});
    return Number(json.namespaces?.[this.ns]?.vectorCount ?? 0);
  }

  async clear(): Promise<void> {
    await this.http.request('POST', '/vectors/delete', { namespace: this.ns, deleteAll: true }, [404]);
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try { await this.http.request('POST', '/describe_index_stats', {}); return { ok: true, detail: 'Pinecone reachable (paid cloud provider)' }; }
    catch (error) { return { ok: false, detail: error instanceof Error ? error.message : 'unreachable' }; }
  }
}
