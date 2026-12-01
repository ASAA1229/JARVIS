/** ChromaDB adapter (REST v2, no SDK). Enabled only when JARVIS_RAG_CHROMA_URL is set. */
import { ContentCipher } from '../cipher.js';
import type { ChunkFilter, ChunkRecord, ScoredRecord, VectorStore } from '../types.js';
import { fromPayload, HttpJson, RemoteStoreBase, toPayload } from './common.js';

export interface ChromaOptions {
  url: string;
  token?: string | undefined;
  tenant?: string | undefined;
  database?: string | undefined;
  collection?: string | undefined;
  cipher?: ContentCipher | undefined;
  fetchImpl?: typeof fetch;
}

export class ChromaStore extends RemoteStoreBase implements VectorStore {
  readonly id = 'chroma';
  private readonly http: HttpJson;
  private readonly root: string;
  private readonly name: string;
  private collectionId: string | undefined;

  constructor(options: ChromaOptions) {
    super(options.cipher);
    this.http = new HttpJson({
      baseUrl: options.url, label: 'ChromaDB', ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.token ? { headers: { Authorization: 'Bearer ' + options.token } } : {}),
    });
    this.root = `/api/v2/tenants/${encodeURIComponent(options.tenant ?? 'default_tenant')}/databases/${encodeURIComponent(options.database ?? 'default_database')}/collections`;
    this.name = options.collection ?? 'jarvis_rag';
  }

  protected async ensure(_dim: number): Promise<void> {
    const { json } = await this.http.request('POST', this.root, { name: this.name, get_or_create: true, configuration: { hnsw: { space: 'cosine' } } });
    this.collectionId = String(json.id);
  }

  protected override async probe(): Promise<void> {
    const { status, json } = await this.http.request('GET', `${this.root}/${encodeURIComponent(this.name)}`, undefined, [404]);
    if (status === 404) throw new Error('missing');
    this.collectionId = String(json.id);
    this.ready = true;
  }

  private where(collection: string | undefined, documentId?: string): Record<string, unknown> | undefined {
    const parts: Array<Record<string, unknown>> = [];
    if (collection) parts.push({ collection: { $eq: collection } });
    if (documentId) parts.push({ documentId: { $eq: documentId } });
    if (!parts.length) return undefined;
    return parts.length === 1 ? parts[0] : { $and: parts };
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    if (!records.length) return;
    if (records.some((r) => !r.vector)) throw new Error('ChromaDB requires an embedding for every chunk.');
    await this.ensureReady(records[0]!.vector!.length);
    for (let i = 0; i < records.length; i += 64) {
      const batch = records.slice(i, i + 64);
      await this.http.request('POST', `${this.root}/${this.collectionId}/upsert`, {
        ids: batch.map((r) => r.id), embeddings: batch.map((r) => r.vector),
        documents: batch.map(() => ''), metadatas: batch.map((r) => toPayload(r, this.cipher)),
      });
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (!this.ready) { try { await this.probe(); } catch { return; } }
    await this.http.request('POST', `${this.root}/${this.collectionId}/delete`, { where: this.where(undefined, documentId) });
  }

  protected async queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]> {
    const where = this.where(collection);
    const { json } = await this.http.request('POST', `${this.root}/${this.collectionId}/query`, {
      query_embeddings: [vector], n_results: k, include: ['metadatas', 'distances'], ...(where ? { where } : {}),
    });
    const metas: any[] = json.metadatas?.[0] ?? [];
    const dists: number[] = json.distances?.[0] ?? [];
    return metas.map((meta, i) => ({ record: fromPayload(meta, this.cipher), score: 1 - Number(dists[i] ?? 1) }));
  }

  protected async scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]> {
    const out: ChunkRecord[] = [];
    const where = this.where(collection);
    while (out.length < limit) {
      const page = Math.min(300, limit - out.length);
      const { json } = await this.http.request('POST', `${this.root}/${this.collectionId}/get`, {
        limit: page, offset: out.length, include: ['metadatas'], ...(where ? { where } : {}),
      });
      const metas: any[] = json.metadatas ?? [];
      for (const meta of metas) out.push(fromPayload(meta, this.cipher));
      if (metas.length < page) break;
    }
    return out;
  }

  override async count(filter?: ChunkFilter): Promise<number> {
    if (!this.ready) { try { await this.probe(); } catch { return 0; } }
    if (filter && Object.keys(filter).length) return super.count(filter);
    const { json } = await this.http.request('GET', `${this.root}/${this.collectionId}/count`);
    return Number(json);
  }

  async clear(): Promise<void> {
    await this.http.request('DELETE', `${this.root}/${encodeURIComponent(this.name)}`, undefined, [404]);
    this.ready = false; this.dim = undefined; this.collectionId = undefined;
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try { await this.http.request('GET', '/api/v2/heartbeat'); return { ok: true, detail: 'ChromaDB reachable' }; }
    catch (error) { return { ok: false, detail: error instanceof Error ? error.message : 'unreachable' }; }
  }
}
