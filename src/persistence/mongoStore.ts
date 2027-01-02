/**
 * MongoDB: documents (learning content). Each document keeps small queryable metadata in the clear and
 * the content in `payload`, AES-256-GCM encrypted with the owner-token-derived key.
 */
import { MongoClient, type Db } from 'mongodb';
import { ColumnCipher } from '../storage/columnCipher.js';
import type { EncryptedCell } from './encryptedCells.js';

export const MONGO_CIPHER_PURPOSE = 'JARVIS-DB-MONGO-V1';

export const MONGO_COLLECTIONS = ['episodes', 'memory_items', 'learning_events', 'batches'] as const;
export type MongoCollectionName = typeof MONGO_COLLECTIONS[number];

export class MongoDocStore {
  private client?: MongoClient;
  private db?: Db;
  private readonly cipher: ColumnCipher;

  constructor(private readonly uri: string, readonly dbName: string, ownerControlToken: string) {
    this.cipher = new ColumnCipher(ownerControlToken, MONGO_CIPHER_PURPOSE);
  }

  async connect(): Promise<void> {
    this.client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 4000, connectTimeoutMS: 4000, appName: 'jarvis' });
    await this.client.connect();
    this.db = this.client.db(this.dbName);
    await this.db.command({ ping: 1 });
    for (const name of MONGO_COLLECTIONS) await this.db.collection(name).createIndex({ status: 1, createdAt: -1 });
    await this.db.collection('_migrations').updateOne({ _id: 'v1' as never }, { $setOnInsert: { appliedAt: Date.now() } }, { upsert: true });
  }

  private d(): Db { if (!this.db) throw new Error('MongoDB store is not connected'); return this.db; }
  async close(): Promise<void> { const c = this.client; this.client = undefined; this.db = undefined; await c?.close(); }

  async put(collection: MongoCollectionName, id: string, meta: { status?: string; createdAt: number; version?: string }, content: unknown): Promise<void> {
    const payload = this.cipher.encrypt(JSON.stringify(content), `${collection}.${id}`);
    await this.d().collection(collection).replaceOne({ _id: id as never }, { ...meta, payload, syncedAt: Date.now() }, { upsert: true });
  }
  /** Removes the documents with these ids. Ids that are already gone are not an error. */
  async deleteRows(collection: MongoCollectionName, ids: readonly string[]): Promise<number> {
    let removed = 0;
    for (let i = 0; i < ids.length; i += 500) removed += (await this.d().collection(collection).deleteMany({ _id: { $in: ids.slice(i, i + 500) as never[] } })).deletedCount;
    return removed;
  }
  /** Stored documents exactly as they are (payload still encrypted). */
  async rawRows(collection: MongoCollectionName, ids: readonly string[]): Promise<Array<Record<string, unknown>>> {
    return this.d().collection(collection).find({ _id: { $in: [...ids] as never[] } }).toArray();
  }
  async count(collection: MongoCollectionName): Promise<number> { return this.d().collection(collection).countDocuments({}); }
  /** id -> `status|version`, to skip documents that have not changed. */
  async stamps(collection: MongoCollectionName): Promise<Map<string, string>> {
    const docs = await this.d().collection(collection).find({}, { projection: { status: 1, version: 1 } }).toArray();
    return new Map(docs.map((x) => [String(x._id), `${String(x.status ?? '')}|${String(x.version ?? '')}`]));
  }
  async list(collection: MongoCollectionName): Promise<Array<{ id: string; content: unknown }>> {
    const docs = await this.d().collection(collection).find({}).sort({ createdAt: -1 }).toArray();
    return docs.map((x) => ({ id: String(x._id), content: JSON.parse(this.cipher.decrypt(String(x.payload), `${collection}.${String(x._id)}`)) as unknown }));
  }
  /** Encrypted values for key rotation, as { scope, id, aad, value }. */
  async *encryptedCells(): AsyncGenerator<EncryptedCell> {
    for (const collection of MONGO_COLLECTIONS) {
      for await (const doc of this.d().collection(collection).find({}, { projection: { payload: 1 } })) {
        yield { scope: collection, id: String(doc._id), aad: `${collection}.${String(doc._id)}`, value: String(doc.payload) };
      }
    }
  }
  /** Swaps one encrypted value, only if it is still the one that was read. */
  async replaceCell(cell: EncryptedCell, value: string): Promise<void> {
    await this.d().collection(cell.scope).updateOne({ _id: cell.id as never, payload: cell.value }, { $set: { payload: value } });
  }
  async dropDatabaseForTests(): Promise<void> {
    if (!/^jarvis_test_/.test(this.dbName)) throw new Error('refusing to drop a non-test database');
    await this.d().dropDatabase();
  }
}
