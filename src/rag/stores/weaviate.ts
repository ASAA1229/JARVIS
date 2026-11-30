/** Weaviate adapter (REST + GraphQL, no SDK). Enabled only when JARVIS_RAG_WEAVIATE_URL is set. */
import { ContentCipher } from '../cipher.js';
import { sha256 } from '../text.js';
import type { ChunkFilter, ChunkRecord, ScoredRecord, VectorStore } from '../types.js';
import { fromPayload, HttpJson, RemoteStoreBase, toPayload } from './common.js';

export interface WeaviateOptions {
  url: string;
  apiKey?: string | undefined;
  className?: string | undefined;
  cipher?: ContentCipher | undefined;
  fetchImpl?: typeof fetch;
}

const FIELDS = ['documentId', 'chunkId', 'ordinal', 'content', 'source', 'type', 'date', 'collection', 'approval', 'totalChunks', 'project', 'path', 'author', 'aclOwner', 'title', 'section', 'page'];
const NUMERIC = new Set(['ordinal', 'date', 'totalChunks', 'page']);
const uuidOf = (id: string): string => {
  const h = sha256(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const gqlString = (value: string): string => JSON.stringify(value);

export class WeaviateStore extends RemoteStoreBase implements VectorStore {
  readonly id = 'weaviate';
  private readonly http: HttpJson;
  private readonly cls: string;

  constructor(options: WeaviateOptions) {
    super(options.cipher);
    this.http = new HttpJson({
      baseUrl: options.url, label: 'Weaviate', ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.apiKey ? { headers: { Authorization: 'Bearer ' + options.apiKey } } : {}),
    });
    const raw = (options.className ?? 'JarvisRag').replace(/[^A-Za-z0-9_]/g, '');
    this.cls = raw.charAt(0).toUpperCase() + raw.slice(1) || 'JarvisRag';
  }

  protected async ensure(_dim: number): Promise<void> {
    const found = await this.http.request('GET', `/v1/schema/${this.cls}`, undefined, [404]);
    if (found.status !== 404) return;
    const text = (name: string) => ({ name, dataType: ['text'], indexFilterable: true, indexSearchable: false });
    const int = (name: string) => ({ name, dataType: ['int'], indexFilterable: true });
    await this.http.request('POST', '/v1/schema', {
      class: this.cls, vectorizer: 'none', vectorIndexConfig: { distance: 'cosine' },
      properties: FIELDS.map((f) => (NUMERIC.has(f) ? int(f) : text(f))),
    });
  }

  protected override async probe(): Promise<void> {
    const found = await this.http.request('GET', `/v1/schema/${this.cls}`, undefined, [404]);
    if (found.status === 404) throw new Error('missing');
    this.ready = true;
  }

  private where(collection: string | undefined, documentId?: string): string {
    const operands: string[] = [];
    if (collection) operands.push(`{path:["collection"],operator:Equal,valueText:${gqlString(collection)}}`);
    if (documentId) operands.push(`{path:["documentId"],operator:Equal,valueText:${gqlString(documentId)}}`);
    if (!operands.length) return '';
    return operands.length === 1 ? `where:${operands[0]}` : `where:{operator:And,operands:[${operands.join(',')}]}`;
  }

  private async graphql(query: string): Promise<any> {
    const { json } = await this.http.request('POST', '/v1/graphql', { query });
    if (json.errors?.length) throw new Error('Weaviate GraphQL error: ' + String(json.errors[0]?.message ?? '').slice(0, 200));
    return json.data;
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    if (!records.length) return;
    if (records.some((r) => !r.vector)) throw new Error('Weaviate requires an embedding for every chunk.');
    await this.ensureReady(records[0]!.vector!.length);
    for (let i = 0; i < records.length; i += 64) {
      await this.http.request('POST', '/v1/batch/objects', {
        objects: records.slice(i, i + 64).map((r) => ({ class: this.cls, id: uuidOf(r.id), vector: r.vector, properties: toPayload(r, this.cipher) })),
      });
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    if (!this.ready) { try { await this.probe(); } catch { return; } }
    await this.http.request('DELETE', '/v1/batch/objects', {
      match: { class: this.cls, where: { path: ['documentId'], operator: 'Equal', valueText: documentId } },
    });
  }

  protected async queryNative(vector: number[], collection: string | undefined, k: number): Promise<ScoredRecord[]> {
    const where = this.where(collection);
    const data = await this.graphql(`{Get{${this.cls}(nearVector:{vector:[${vector.join(',')}]},limit:${k}${where ? ',' + where : ''}){${FIELDS.join(' ')} _additional{distance}}}}`);
    return (data?.Get?.[this.cls] ?? []).map((row: any) => ({ record: fromPayload(row, this.cipher), score: 1 - Number(row._additional?.distance ?? 1) }));
  }

  protected async scanNative(collection: string | undefined, limit: number): Promise<ChunkRecord[]> {
    const out: ChunkRecord[] = [];
    const where = this.where(collection);
    while (out.length < limit) {
      const page = Math.min(200, limit - out.length);
      const data = await this.graphql(`{Get{${this.cls}(limit:${page},offset:${out.length}${where ? ',' + where : ''}){${FIELDS.join(' ')}}}}`);
      const rows: any[] = data?.Get?.[this.cls] ?? [];
      for (const row of rows) out.push(fromPayload(row, this.cipher));
      if (rows.length < page) break;
    }
    return out;
  }

  override async count(filter?: ChunkFilter): Promise<number> {
    if (!this.ready) { try { await this.probe(); } catch { return 0; } }
    if (filter && Object.keys(filter).length) return super.count(filter);
    const data = await this.graphql(`{Aggregate{${this.cls}{meta{count}}}}`);
    return Number(data?.Aggregate?.[this.cls]?.[0]?.meta?.count ?? 0);
  }

  async clear(): Promise<void> {
    await this.http.request('DELETE', `/v1/schema/${this.cls}`, undefined, [404]);
    this.ready = false; this.dim = undefined;
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try { await this.http.request('GET', '/v1/.well-known/ready'); return { ok: true, detail: 'Weaviate reachable' }; }
    catch (error) { return { ok: false, detail: error instanceof Error ? error.message : 'unreachable' }; }
  }
}
