/**
 * Vector store adapter contract (E3:D4.24): one shared suite run against the local SQLite store and
 * against the Qdrant and ChromaDB HTTP adapters talking to in-process fake HTTP servers on loopback.
 * Also: encryption at rest, int8 quantization, and Pinecone disabled without the paid flag.
 * TEMPORARY / TEST DATA: every record and token below is synthetic.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ChromaStore, ContentCipher, LocalSqliteStore, PineconeStore, QdrantStore, adapterStatuses, createVectorStore, cosine,
  type ChunkRecord, type VectorStore,
} from '../src/rag/index.js';

const TOKEN = 'test-owner-token-TEMPORARY-TEST-DATA-0123456789';
const cipher = new ContentCipher(TOKEN);
const servers: Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

type Handler = (method: string, path: string, body: any) => { status?: number; json: unknown };
async function fakeServer(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const out = handler(req.method ?? 'GET', req.url ?? '/', raw ? JSON.parse(raw) : undefined);
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(out.json));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

function fakeQdrant(): Promise<string> {
  let size: number | undefined;
  const points = new Map<string, { vector: number[]; payload: Record<string, unknown> }>();
  const match = (payload: Record<string, unknown>, filter: any) => (filter?.must ?? []).every((m: any) => payload[m.key] === m.match.value);
  return fakeServer((method, url, body) => {
    const path = url.split('?')[0]!;
    if (path === '/collections') return { json: { result: { collections: [] } } };
    if (path === '/collections/jarvis_rag') {
      if (method === 'GET') return size === undefined ? { status: 404, json: { status: { error: 'Not found' } } } : { json: { result: { config: { params: { vectors: { size } } } } } };
      if (method === 'PUT') { size = body.vectors.size; return { json: { result: true } }; }
      if (method === 'DELETE') { size = undefined; points.clear(); return { json: { result: true } }; }
    }
    if (path === '/collections/jarvis_rag/points' && method === 'PUT') { for (const p of body.points) points.set(p.id, { vector: p.vector, payload: p.payload }); return { json: { result: {} } }; }
    if (path === '/collections/jarvis_rag/points/delete') { for (const [id, p] of points) if (match(p.payload, body.filter)) points.delete(id); return { json: { result: {} } }; }
    if (path === '/collections/jarvis_rag/points/search') {
      const hits = [...points.values()].filter((p) => match(p.payload, body.filter)).map((p) => ({ payload: p.payload, score: cosine(p.vector, body.vector) }))
        .sort((a, b) => b.score - a.score).slice(0, body.limit);
      return { json: { result: hits } };
    }
    if (path === '/collections/jarvis_rag/points/scroll') {
      const all = [...points.values()].filter((p) => match(p.payload, body.filter));
      const start = Number(body.offset ?? 0);
      const page = all.slice(start, start + body.limit);
      return { json: { result: { points: page.map((p) => ({ payload: p.payload })), next_page_offset: start + body.limit < all.length ? start + body.limit : null } } };
    }
    if (path === '/collections/jarvis_rag/points/count') return { json: { result: { count: points.size } } };
    return { status: 404, json: { status: { error: 'unknown ' + path } } };
  });
}

function fakeChroma(): Promise<string> {
  const root = '/api/v2/tenants/default_tenant/databases/default_database/collections';
  let exists = false;
  const rows = new Map<string, { vector: number[]; meta: Record<string, unknown> }>();
  const where = (meta: Record<string, unknown>, w: any): boolean => {
    if (!w) return true;
    if (w.$and) return w.$and.every((part: any) => where(meta, part));
    return Object.entries(w).every(([key, cond]: [string, any]) => meta[key] === cond.$eq);
  };
  return fakeServer((method, url, body) => {
    if (url === '/api/v2/heartbeat') return { json: { 'nanosecond heartbeat': 1 } };
    if (url === root && method === 'POST') { exists = true; return { json: { id: 'c1', name: body.name } }; }
    if (url === root + '/jarvis_rag') {
      if (method === 'GET') return exists ? { json: { id: 'c1' } } : { status: 404, json: { error: 'NotFound' } };
      if (method === 'DELETE') { exists = false; rows.clear(); return { json: {} }; }
    }
    if (url === root + '/c1/upsert') { body.ids.forEach((id: string, i: number) => rows.set(id, { vector: body.embeddings[i], meta: body.metadatas[i] })); return { json: {} }; }
    if (url === root + '/c1/delete') { for (const [id, r] of rows) if (where(r.meta, body.where)) rows.delete(id); return { json: {} }; }
    if (url === root + '/c1/query') {
      const hits = [...rows.values()].filter((r) => where(r.meta, body.where)).map((r) => ({ meta: r.meta, d: 1 - cosine(r.vector, body.query_embeddings[0]) }))
        .sort((a, b) => a.d - b.d).slice(0, body.n_results);
      return { json: { metadatas: [hits.map((h) => h.meta)], distances: [hits.map((h) => h.d)] } };
    }
    if (url === root + '/c1/get') {
      const all = [...rows.values()].filter((r) => where(r.meta, body.where)).slice(body.offset, body.offset + body.limit);
      return { json: { metadatas: all.map((r) => r.meta) } };
    }
    if (url === root + '/c1/count') return { json: rows.size };
    return { status: 404, json: { error: 'unknown ' + url } };
  });
}

function record(doc: string, ordinal: number, collection: string, content: string, vector: number[]): ChunkRecord {
  return {
    id: `${doc}:${ordinal}`, documentId: doc, ordinal, content, vector,
    meta: { source: doc + '.md', type: 'file', date: 1_700_000_000_000 + ordinal, collection, approval: 'approved', totalChunks: 2, project: collection === 'a' ? 'atlas' : undefined, title: 'T ' + doc },
  };
}

async function contract(name: string, make: () => Promise<VectorStore>): Promise<void> {
  await test(`vector store contract: ${name}`, async () => {
    const store = await make();
    await store.init(3);
    await store.upsert([
      record('d1', 0, 'a', 'alpha one', [1, 0, 0]), record('d1', 1, 'a', 'alpha two', [0.9, 0.1, 0]),
      record('d2', 0, 'b', 'beta one', [0, 1, 0]), record('d2', 1, 'b', 'beta two', [0, 0.9, 0.1]),
    ]);
    assert.equal(await store.count(), 4);
    assert.equal(await store.count({ collections: ['a'] }), 2);

    const hits = await store.query([1, 0, 0], { collections: ['a', 'b'] }, 3);
    assert.equal(hits[0]!.record.id, 'd1:0');
    assert.equal(hits[0]!.record.content, 'alpha one', 'content round-trips (decrypted)');
    assert.ok(hits[0]!.score > 0.99);
    assert.ok(hits.every((h, i) => i === 0 || hits[i - 1]!.score >= h.score), 'sorted by score');
    const onlyB = await store.query([1, 0, 0], { collections: ['b'] }, 5);
    assert.ok(onlyB.length > 0 && onlyB.every((h) => h.record.meta.collection === 'b'), 'collection filter');
    const project = await store.query([1, 0, 0], { collections: ['a', 'b'], projects: ['atlas'] }, 5);
    assert.ok(project.every((h) => h.record.meta.project === 'atlas'), 'metadata filter');

    const scanned = await store.scan({ collections: ['b'] }, 10);
    assert.deepEqual(scanned.map((r) => r.id).sort(), ['d2:0', 'd2:1']);
    assert.equal(scanned[0]!.meta.title, 'T d2');

    await store.deleteDocument('d1');
    assert.equal(await store.count(), 2);
    assert.equal((await store.query([1, 0, 0], { collections: ['a'] }, 5)).length, 0);
    assert.equal((await store.health()).ok, true);
    await store.clear();
    assert.equal(await store.count(), 0);
    await store.close();
  });
}

await contract('local SQLite', async () => new LocalSqliteStore({ path: ':memory:', cipher }));
await contract('local SQLite (int8)', async () => new LocalSqliteStore({ path: ':memory:', cipher, quantize: 'int8' }));
await contract('Qdrant over HTTP (fake server)', async () => new QdrantStore({ url: await fakeQdrant(), cipher }));
await contract('ChromaDB over HTTP (fake server)', async () => new ChromaStore({ url: await fakeChroma(), cipher }));

test('local store encrypts chunk bodies at rest and checks dimensions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rag-store-'));
  const path = join(dir, 'rag.sqlite');
  try {
    const store = new LocalSqliteStore({ path, cipher });
    await store.upsert([record('d1', 0, 'a', 'TOP SECRET fixture text', [1, 0, 0])]);
    await assert.rejects(store.upsert([record('d2', 0, 'a', 'x', [1, 0])]), /dimension/);
    await store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare('SELECT content FROM chunks').get() as { content: string };
    db.close();
    assert.match(row.content, /^enc1:/);
    assert.ok(!row.content.includes('TOP SECRET'));
    const reopened = new LocalSqliteStore({ path, cipher });
    assert.equal((await reopened.scan({}, 5))[0]!.content, 'TOP SECRET fixture text');
    await reopened.close();
    const wrong = new LocalSqliteStore({ path, cipher: new ContentCipher('another-owner-token-TEMPORARY-TEST-DATA-00') });
    await assert.rejects(wrong.scan({}, 5));
    await wrong.close();
  } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows file lock */ } }
});

test('remote adapters are disabled unless configured; Pinecone needs the explicit paid flag', () => {
  const none = adapterStatuses({});
  assert.deepEqual(none.filter((a) => a.enabled).map((a) => a.kind), ['local']);
  assert.equal(none.find((a) => a.kind === 'local')!.selected, true);
  assert.match(none.find((a) => a.kind === 'pinecone')!.note, /paid/);

  const env = { JARVIS_RAG_STORE: 'pinecone', JARVIS_RAG_PINECONE_HOST: 'https://index.example.invalid', JARVIS_RAG_PINECONE_API_KEY: 'TEMPORARY-TEST-KEY' };
  assert.throws(() => createVectorStore({ ownerControlToken: TOKEN, localPath: ':memory:', env }), /paid cloud provider/);
  assert.throws(() => new PineconeStore({ host: 'https://index.example.invalid', apiKey: 'k', paidProviderEnabled: false, cipher }), /disabled/);
  assert.equal(adapterStatuses(env).find((a) => a.kind === 'pinecone')!.enabled, false);
  const paid = { ...env, JARVIS_RAG_PINECONE_PAID: '1' };
  assert.equal(createVectorStore({ ownerControlToken: TOKEN, localPath: ':memory:', env: paid }).id, 'pinecone');

  assert.throws(() => createVectorStore({ ownerControlToken: TOKEN, localPath: ':memory:', env: { JARVIS_RAG_STORE: 'qdrant' } }), /JARVIS_RAG_QDRANT_URL/);
  assert.throws(() => new QdrantStore({ url: 'https://qdrant.example.com', cipher }), /self-hosted/);
  assert.equal(createVectorStore({ ownerControlToken: TOKEN, localPath: ':memory:', env: {} }).id, 'local');
});
