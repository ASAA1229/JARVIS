/**
 * Default vector store: zero setup, built on Node's built-in node:sqlite.
 *
 * - chunks table: filterable metadata in clear columns, chunk body encrypted (AES-256-GCM via
 *   ContentCipher, key derived from the owner control token).
 * - vectors table: unit-normalised embeddings as float32 or, optionally, int8 with a per-vector
 *   scale (4x smaller; cosine error is typically below 1%).
 * - query = brute-force dot product over the filtered rows (exact; fine up to ~100k chunks).
 *
 * Not encrypted: metadata columns (needed for filtering) and vectors (needed for similarity).
 * The SQLite file should live in the owner's data directory; bodies are never stored in clear.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContentCipher } from '../cipher.js';
import { RagError, type ChunkFilter, type ChunkMeta, type ChunkRecord, type ScoredRecord, type VectorStore } from '../types.js';

export interface LocalStoreOptions {
  /** File path, or ':memory:' for tests. */
  path: string;
  cipher: ContentCipher;
  quantize?: 'none' | 'int8';
}

function normalize(vector: ArrayLike<number>): Float32Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!;
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! / norm;
  return out;
}

export class LocalSqliteStore implements VectorStore {
  readonly id = 'local';
  readonly requiresVectors = false;
  private readonly db: DatabaseSync;
  private readonly cipher: ContentCipher;
  private readonly quantize: 'none' | 'int8';

  constructor(options: LocalStoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true });
    this.db = new DatabaseSync(options.path);
    this.cipher = options.cipher;
    this.quantize = options.quantize ?? 'none';
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        collection TEXT NOT NULL, source TEXT NOT NULL, type TEXT NOT NULL, project TEXT,
        date INTEGER NOT NULL, acl_owner TEXT, meta_json TEXT NOT NULL, content TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(document_id);
      CREATE INDEX IF NOT EXISTS chunks_collection ON chunks(collection);
      CREATE TABLE IF NOT EXISTS vectors (
        chunk_id TEXT PRIMARY KEY, dim INTEGER NOT NULL, scale REAL NOT NULL, quant TEXT NOT NULL, data BLOB NOT NULL
      );
    `);
  }

  private getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  async init(dim?: number): Promise<void> {
    if (dim !== undefined) this.checkDim(dim);
  }

  private checkDim(dim: number): void {
    const stored = this.getMeta('dim');
    if (stored !== undefined && Number(stored) !== dim) {
      throw new RagError(`Vector dimension ${dim} does not match the index dimension ${stored}; reindex after changing the embedding model.`, 'dimension_mismatch');
    }
  }

  /** Dimension of the stored vectors, when any exist. */
  dimension(): number | undefined {
    const stored = this.getMeta('dim');
    return stored === undefined ? undefined : Number(stored);
  }

  private where(filter: ChunkFilter | undefined, alias = 'c'): { sql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const inList = (column: string, values: Array<string | number> | undefined) => {
      if (!values) return;
      if (!values.length) { clauses.push('0'); return; }
      clauses.push(`${alias}.${column} IN (${values.map(() => '?').join(',')})`);
      params.push(...values);
    };
    if (filter) {
      inList('collection', filter.collections); inList('type', filter.types); inList('project', filter.projects);
      inList('source', filter.sources); inList('document_id', filter.documentIds);
      if (filter.aclOwner !== undefined) { clauses.push(`(${alias}.acl_owner IS NULL OR ${alias}.acl_owner = '' OR ${alias}.acl_owner = ?)`); params.push(filter.aclOwner); }
      if (filter.dateFrom !== undefined) { clauses.push(`${alias}.date >= ?`); params.push(filter.dateFrom); }
      if (filter.dateTo !== undefined) { clauses.push(`${alias}.date <= ?`); params.push(filter.dateTo); }
    }
    return { sql: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
  }

  private rowToRecord(row: any): ChunkRecord {
    const meta = JSON.parse(row.meta_json) as ChunkMeta;
    return { id: row.id, documentId: row.document_id, ordinal: row.ordinal, content: this.cipher.decrypt(row.content), meta };
  }

  async upsert(records: ChunkRecord[]): Promise<void> {
    for (const r of records) if (r.vector) this.checkDim(r.vector.length);
    const insertChunk = this.db.prepare(`INSERT OR REPLACE INTO chunks (id, document_id, ordinal, collection, source, type, project, date, acl_owner, meta_json, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertVector = this.db.prepare('INSERT OR REPLACE INTO vectors (chunk_id, dim, scale, quant, data) VALUES (?, ?, ?, ?, ?)');
    const deleteVector = this.db.prepare('DELETE FROM vectors WHERE chunk_id = ?');
    this.db.exec('BEGIN');
    try {
      for (const r of records) {
        const m = r.meta;
        insertChunk.run(r.id, r.documentId, r.ordinal, m.collection, m.source, m.type, m.project ?? null, m.date, m.aclOwner ?? null, JSON.stringify(m), this.cipher.encrypt(r.content));
        if (!r.vector) { deleteVector.run(r.id); continue; }
        const unit = normalize(r.vector);
        if (this.quantize === 'int8') {
          let max = 0;
          for (const v of unit) max = Math.max(max, Math.abs(v));
          const scale = max / 127 || 1;
          const q = new Int8Array(unit.length);
          for (let i = 0; i < unit.length; i++) q[i] = Math.round(unit[i]! / scale);
          insertVector.run(r.id, unit.length, scale, 'int8', new Uint8Array(q.buffer));
        } else {
          insertVector.run(r.id, unit.length, 1, 'f32', new Uint8Array(unit.buffer));
        }
      }
      const first = records.find((r) => r.vector);
      if (first && this.getMeta('dim') === undefined) this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('dim', String(first.vector!.length));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
    this.db.prepare('DELETE FROM vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)').run(documentId);
    this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(documentId);
  }

  async query(vector: number[], filter: ChunkFilter, k: number): Promise<ScoredRecord[]> {
    this.checkDim(vector.length);
    const q = normalize(vector);
    const { sql, params } = this.where(filter);
    const rows = this.db.prepare(`SELECT v.chunk_id AS id, v.scale AS scale, v.quant AS quant, v.data AS data FROM vectors v JOIN chunks c ON c.id = v.chunk_id ${sql}`).all(...params) as any[];
    const scored: Array<{ id: string; score: number }> = [];
    for (const row of rows) {
      const data = row.data as Uint8Array;
      let dot = 0;
      if (row.quant === 'int8') {
        const v = new Int8Array(data.buffer, data.byteOffset, data.byteLength);
        for (let i = 0; i < q.length; i++) dot += q[i]! * v[i]!;
        dot *= row.scale;
      } else {
        const v = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        for (let i = 0; i < q.length; i++) dot += q[i]! * v[i]!;
      }
      scored.push({ id: row.id, score: dot });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, k);
    const fetch = this.db.prepare('SELECT * FROM chunks WHERE id = ?');
    return top.map((t) => ({ record: this.rowToRecord(fetch.get(t.id)), score: t.score }));
  }

  async scan(filter: ChunkFilter, limit: number): Promise<ChunkRecord[]> {
    const { sql, params } = this.where(filter);
    const rows = this.db.prepare(`SELECT c.* FROM chunks c ${sql} ORDER BY c.date DESC, c.document_id, c.ordinal LIMIT ?`).all(...params, limit) as any[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async count(filter?: ChunkFilter): Promise<number> {
    const { sql, params } = this.where(filter);
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM chunks c ${sql}`).get(...params) as { n: number }).n;
  }

  async clear(): Promise<void> {
    this.db.exec('DELETE FROM vectors; DELETE FROM chunks; DELETE FROM meta;');
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    const n = await this.count();
    return { ok: true, detail: `local SQLite store, ${n} chunks, ${this.quantize === 'int8' ? 'int8' : 'float32'} vectors` };
  }

  async close(): Promise<void> {
    try { this.db.close(); } catch { /* already closed */ }
  }
}
