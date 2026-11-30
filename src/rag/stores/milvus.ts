/** Milvus adapter (RESTful API v2, no SDK). Enabled only when JARVIS_RAG_MILVUS_URL is set. */
import { ContentCipher } from '../cipher.js';
import type { ChunkFilter, ChunkRecord, ScoredRecord, VectorStore } from '../types.js';
import { fromPayload, HttpJson, RemoteStoreBase, toPayload } from './common.js';

export interface MilvusOptions {
  url: string;
  token?: string | undefined;
  collection?: string | undefined;
  cipher?: ContentCipher | undefined;
  fetchImpl?: typeof fetch;
}

const q = (value: string): string => JSON.stringify(value);

export class MilvusStore extends RemoteStoreBase implements VectorStore {
  readonly id = 'milvus';
  private readonly http: HttpJson;
  private readonly name: string;

  constructor(options: MilvusOptions) {
    super(options.cipher);
    this.http = new HttpJson({
      baseUrl: options.url, label: 'Milvus', ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.token ? { headers: { Authorization: 'Bearer ' + options.token } } : {}),
    });
    this.name = (options.collection ?? 'jarvis_rag').replace(/[^A-Za-z0-9_]/g, '_');
  }

  private async call(path: string, body: Record<string, unknown>): Promise<any> {
    const { json } = await this.http.request('POST', '/v2/vectordb' + path, { collectionName: this.name, ...body });
    if (json.code !== undefined && json.code !== 0 && json.code !== 200) throw new Error('Milvus error: ' + String(json.message ?? json.code).slice(0, 200));
    return json;
  }

  protected async ensure(dim: number): Promise<void> {
    const has = await this.call('/collections/has', {});
    if (has.data?.has) return;
    await this.call('/collections/create', {
      dimension: dim, metricType: 'COSINE', primaryFieldName: 'id', idType: 'VarChar', vectorFieldName: 'vector',
      params: { max_length: 128, enableDynamicField: true }, autoID: false,
    });
  }

  protected override async probe(): Promise<void> {
    const has = await this.call('/collections/has', {});
    if (!has.data?.has) throw new Error('missing');
    this.ready = true;
  }

  private expr(collection: string | undefined, documentId?: string): string {
    const parts = ['id != ""'];
    if (collection) parts.push(`collection == ${q(collection)}`);
    if (documentId) parts.push(`documentId == ${q(documentId)}`);
    return parts.join(' and ');
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    if (!records.length) return;
    if (records.some((r) => !r.vector)) throw new Error('Milvus requires an embedding for every chunk.');
    await this.ensureReady(records[0]!.vector!.length);
    for (let i = 0; i < records.length; i += 64) {
      await this.call('/entities/upsert', { data: records.slice(i, i + 64).map((r) => ({ id: r.id, vector: r.vector, ...toPayload(r, this.cipher) })) });
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (!this.ready) { try { await this.probe(); } catch { return; } }
    await this.call('/entities/delete', { filter: this.expr(undefined, documentId) });
  }

  protected async queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]> {
    const res = await this.call('/entities/search', { data: [vector], annsField: 'vector', limit: k, filter: this.expr(collection), outputFields: ['*'] });
    // COSINE metric: Milvus returns the cosine similarity as `distance`.
    return (res.data ?? []).map((row: any) => ({ record: fromPayload(row, this.cipher), score: Number(row.distance) }));
  }

  protected async scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]> {
    const out: ChunkRecord[] = [];
    while (out.length < limit) {
      const page = Math.min(200, limit - out.length);
      const res = await this.call('/entities/query', { filter: this.expr(collection), outputFields: ['*'], limit: page, offset: out.length });
      const rows: any[] = res.data ?? [];
      for (const row of rows) out.push(fromPayload(row, this.cipher));
      if (rows.length < page) break;
    }
    return out;
  }

  override async count(filter?: ChunkFilter): Promise<number> {
    if (!this.ready) { try { await this.probe(); } catch { return 0; } }
    return super.count(filter);
  }

  async clear(): Promise<void> {
    try { await this.call('/collections/drop', {}); } catch { /* absent */ }
    this.ready = false; this.dim = undefined;
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try { await this.http.request('POST', '/v2/vectordb/collections/list', {}); return { ok: true, detail: 'Milvus reachable' }; }
    catch (error) { return { ok: false, detail: error instanceof Error ? error.message : 'unreachable' }; }
  }
}
