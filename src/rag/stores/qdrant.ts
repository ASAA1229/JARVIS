/** Qdrant adapter (REST, no SDK). Enabled only when JARVIS_RAG_QDRANT_URL is set. */
import { ContentCipher } from '../cipher.js';
import { sha256 } from '../text.js';
import type { ChunkFilter, ChunkRecord, ScoredRecord, VectorStore } from '../types.js';
import { fromPayload, HttpJson, RemoteStoreBase, toPayload, type HttpClientOptions } from './common.js';

export interface QdrantOptions {
  url: string;
  apiKey?: string | undefined;
  collection?: string | undefined;
  cipher?: ContentCipher | undefined;
  fetchImpl?: typeof fetch;
}

const uuidOf = (id: string): string => {
  const h = sha256(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

export class QdrantStore extends RemoteStoreBase implements VectorStore {
  readonly id = 'qdrant';
  private readonly http: HttpJson;
  private readonly name: string;

  constructor(options: QdrantOptions) {
    super(options.cipher);
    const clientOptions: HttpClientOptions = {
      baseUrl: options.url, label: 'Qdrant', ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.apiKey ? { headers: { 'api-key': options.apiKey } } : {}),
    };
    this.http = new HttpJson(clientOptions);
    this.name = encodeURIComponent(options.collection ?? 'jarvis_rag');
  }

  protected async ensure(dim: number): Promise<void> {
    const found = await this.http.request('GET', `/collections/${this.name}`, undefined, [404]);
    if (found.status === 404) await this.http.request('PUT', `/collections/${this.name}`, { vectors: { size: dim, distance: 'Cosine' } });
  }

  protected override async probe(): Promise<void> {
    const found = await this.http.request('GET', `/collections/${this.name}`, undefined, [404]);
    if (found.status === 404) throw new Error('missing');
    const size = found.json?.result?.config?.params?.vectors?.size;
    if (typeof size === 'number') this.dim = size;
    this.ready = true;
  }

  private filter(collection: string | undefined, documentId?: string) {
    const must: unknown[] = [];
    if (collection) must.push({ key: 'collection', match: { value: collection } });
    if (documentId) must.push({ key: 'documentId', match: { value: documentId } });
    return must.length ? { must } : undefined;
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    const withVectors = records.filter((r) => r.vector);
    if (withVectors.length !== records.length) throw new Error('Qdrant requires an embedding for every chunk.');
    if (!records.length) return;
    await this.ensureReady(records[0]!.vector!.length);
    for (let i = 0; i < records.length; i += 64) {
      await this.http.request('PUT', `/collections/${this.name}/points?wait=true`, {
        points: records.slice(i, i + 64).map((r) => ({ id: uuidOf(r.id), vector: r.vector, payload: toPayload(r, this.cipher) })),
      });
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (!this.ready) { try { await this.probe(); } catch { return; } }
    await this.http.request('POST', `/collections/${this.name}/points/delete?wait=true`, { filter: this.filter(undefined, documentId) });
  }

  protected async queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]> {
    const { json } = await this.http.request('POST', `/collections/${this.name}/points/search`, {
      vector, limit: k, with_payload: true, ...(this.filter(collection) ? { filter: this.filter(collection) } : {}),
    });
    return (json.result ?? []).map((hit: any) => ({ record: fromPayload(hit.payload ?? {}, this.cipher), score: Number(hit.score) }));
  }

  protected async scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]> {
    const out: ChunkRecord[] = [];
    let offset: unknown;
    while (out.length < limit) {
      const { json } = await this.http.request('POST', `/collections/${this.name}/points/scroll`, {
        limit: Math.min(256, limit - out.length), with_payload: true, with_vector: false,
        ...(this.filter(collection) ? { filter: this.filter(collection) } : {}), ...(offset !== undefined ? { offset } : {}),
      });
      for (const point of json.result?.points ?? []) out.push(fromPayload(point.payload ?? {}, this.cipher));
      offset = json.result?.next_page_offset;
      if (offset === null || offset === undefined) break;
    }
    return out;
  }

  override async count(filter?: ChunkFilter): Promise<number> {
    if (!this.ready) { try { await this.probe(); } catch { return 0; } }
    if (filter && Object.keys(filter).length) return super.count(filter);
    const { json } = await this.http.request('POST', `/collections/${this.name}/points/count`, { exact: true });
    return Number(json.result?.count ?? 0);
  }

  async clear(): Promise<void> {
    await this.http.request('DELETE', `/collections/${this.name}`, undefined, [404]);
    this.ready = false; this.dim = undefined;
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try { await this.http.request('GET', '/collections'); return { ok: true, detail: 'Qdrant reachable' }; }
    catch (error) { return { ok: false, detail: error instanceof Error ? error.message : 'unreachable' }; }
  }
}
