/**
 * Advanced RAG (E3:D4.24): retrieval quality, approved-only gate, citations, parsing, tokens,
 * embedding fallback, SQL read-only guard and the unified index.
 * TEMPORARY / TEST DATA: every corpus, token and database below is synthetic test fixture data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { StoredEpisode } from '../src/learning/episodeStore.js';
import {
  ContentCipher, LocalSqliteStore, NoEmbeddings, OllamaEmbeddingService, OrchestratorEmbeddings, RagControl, RagService,
  assertReadOnlySql, chunkByTokens, countTokens, createSqlConnector, extractDocx, formatContext, analyzeDocuments,
  UnifiedIndexer, episodesSource, type EmbeddingProvider, type IndexItem, type IndexSource,
} from '../src/rag/index.js';

const TOKEN = 'test-owner-token-TEMPORARY-TEST-DATA-0123456789';

// Fake embedder: a tiny concept space so synonyms meet (what a real embedding model provides).
const CONCEPTS: Record<string, number> = {
  car: 0, automobile: 0, vehicle: 0, cars: 0,
  maintenance: 1, oil: 1, service: 1, servicing: 1, repair: 1,
  bake: 2, oven: 2, bread: 2, baking: 2, dough: 2,
  garden: 3, plant: 3, soil: 3, plants: 3, gardening: 3,
  money: 4, refund: 4, payment: 4, reimbursement: 4, invoice: 4,
  holiday: 5, vacation: 5, leave: 5, pto: 5,
};
class ConceptEmbeddings implements EmbeddingProvider {
  readonly model = 'fake-concepts';
  calls = 0;
  async status() { return { available: true, model: this.model, dimension: 8 }; }
  async embed(texts: string[]): Promise<number[][]> {
    this.calls++;
    return texts.map((text) => {
      const v = new Array(8).fill(0.01);
      for (const word of text.toLowerCase().split(/[^a-z]+/)) if (word in CONCEPTS) v[CONCEPTS[word]!] += 1;
      return v;
    });
  }
}

function makeService(embeddings: EmbeddingProvider = new ConceptEmbeddings()): RagService {
  const store = new LocalSqliteStore({ path: ':memory:', cipher: new ContentCipher(TOKEN) });
  return new RagService({ store, control: new RagControl(undefined, undefined), embeddings });
}

const CORPUS: Array<{ name: string; text: string }> = [
  { name: 'car.md', text: 'Your vehicle needs an oil change every 5000 miles. Book servicing at the workshop.' },
  { name: 'garden.md', text: 'Garden maintenance: water the plants weekly and refresh the soil each spring.' },
  { name: 'bread.md', text: 'Knead the dough for ten minutes, then use the oven at 220 degrees.' },
  { name: 'refunds.md', text: 'Reimbursement requests need the original invoice and are paid within 14 days.' },
  { name: 'pto.md', text: 'Employees receive 25 days of vacation per year; unused leave expires in March.' },
];
const QUERIES: Array<{ q: string; want: string }> = [
  { q: 'automobile repair schedule', want: 'car.md' },
  { q: 'how do I get my money back', want: 'refunds.md' },
  { q: 'baking instructions', want: 'bread.md' },
  { q: 'holiday allowance', want: 'pto.md' },
];

async function loadCorpus(service: RagService, collection = 'handbook'): Promise<void> {
  for (const doc of CORPUS) await service.ingestText({ sourceName: doc.name, content: doc.text, collection, autoApprove: { by: 'test' } });
}

async function hitRate(service: RagService): Promise<number> {
  let hits = 0;
  for (const { q, want } of QUERIES) {
    const chunks = await service.retrieve(q, { k: 2 });
    if (chunks.some((c) => c.citation.source === want)) hits++;
  }
  return hits / QUERIES.length;
}

test('hybrid retrieval beats keyword-only on the fixture corpus (TEMPORARY / TEST DATA)', async () => {
  const hybrid = makeService();
  const keyword = makeService(new NoEmbeddings('test: keyword-only'));
  await loadCorpus(hybrid); await loadCorpus(keyword);
  const h = await hitRate(hybrid);
  const k = await hitRate(keyword);
  assert.ok(h > k, `hybrid ${h} should beat keyword-only ${k}`);
  assert.equal(h, 1);
  const detail = await hybrid.retrieveDetailed('automobile repair', { k: 3 });
  assert.equal(detail.debug.mode, 'hybrid');
  const kw = await keyword.retrieveDetailed('automobile repair', { k: 3 });
  assert.equal(kw.debug.mode, 'keyword-only');
  assert.match(kw.debug.reason ?? '', /keyword-only/);
});

test('approved-only gate, metadata filters and numbered citations', async () => {
  const service = makeService();
  await loadCorpus(service, 'handbook');
  await service.ingestText({ sourceName: 'secret-plan.md', content: 'Vehicle oil maintenance plan, not approved yet.', collection: 'drafts' });
  await service.ingestText({ sourceName: 'atlas.md', content: 'Atlas vehicle servicing checklist.', collection: 'projects', project: 'atlas', autoApprove: { by: 'test' } });

  const all = await service.retrieve('vehicle oil maintenance', { k: 10 });
  assert.ok(all.length > 0);
  assert.ok(all.every((c) => c.meta.collection !== 'drafts'), 'pending collection must never be returned');
  assert.deepEqual(all.map((c) => c.citation.n), all.map((_, i) => i + 1));
  assert.ok(all.every((c) => c.citation.chunk >= 1 && c.citation.totalChunks >= c.citation.chunk));
  assert.match(formatContext(all), /\[1\] .*chunk 1\/1/);

  // Explicitly requesting a pending collection still returns nothing.
  assert.equal((await service.retrieve('vehicle oil', { sources: ['drafts'] })).length, 0);
  // Approving makes it visible; revoking hides it again.
  service.control.approveCollection('drafts', 'owner');
  assert.ok((await service.retrieve('vehicle oil', { sources: ['drafts'] })).length > 0);
  service.control.revokeCollection('drafts');
  assert.equal((await service.retrieve('vehicle oil', { sources: ['drafts'] })).length, 0);

  const atlas = await service.retrieve('vehicle servicing', { filters: { projects: ['atlas'] }, k: 5 });
  assert.ok(atlas.length > 0 && atlas.every((c) => c.meta.project === 'atlas'));
  const onlyFile = await service.retrieve('vehicle', { filters: { sources: ['car.md'] } });
  assert.ok(onlyFile.every((c) => c.citation.source === 'car.md'));
  const future = await service.retrieve('vehicle', { filters: { dateFrom: Date.now() + 86_400_000 } });
  assert.equal(future.length, 0);

  // Token budget compression.
  const budget = await service.retrieve('vehicle oil maintenance servicing', { k: 5, maxTokens: 40 });
  const used = budget.reduce((s, c) => s + countTokens(c.content), 0);
  assert.ok(used <= 45, 'context should fit the token budget, used ' + used);
});

test('multi-document helper groups sources and flags numeric conflicts', async () => {
  const service = makeService();
  await service.ingestText({ sourceName: 'policy-a.md', content: 'Refund requests are paid within 14 days of the invoice date.', collection: 'policy', autoApprove: { by: 't' } });
  await service.ingestText({ sourceName: 'policy-b.md', content: 'Refund requests are paid within 30 days of the invoice date.', collection: 'policy', autoApprove: { by: 't' } });
  const chunks = await service.retrieve('refund invoice days', { k: 5 });
  const analysis = analyzeDocuments(chunks);
  assert.equal(analysis.groups.length, 2);
  assert.equal(analysis.conflicts[0]?.kind, 'numeric');
  assert.match(analysis.promptBlock, /conflict/i);
});

// ---------- DOCX ----------
function zip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const body = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(entry.data.length, 22); local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(body.length, 20); dir.writeUInt32LE(entry.data.length, 24); dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, name, body); central.push(dir, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('DOCX extraction keeps headings, entities, lists and tables', () => {
  const p = (inner: string, style?: string) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t>${inner}</w:t></w:r></w:p>`;
  const xml = `<?xml version="1.0"?><w:document><w:body>${p('Quarterly Report', 'Heading1')}${p('Sales &amp; marketing grew.')}`
    + `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>`
    + `<w:tbl><w:tr><w:tc>${p('Region')}</w:tc><w:tc>${p('Total')}</w:tc></w:tr></w:tbl></w:body></w:document>`;
  const parsed = extractDocx(zip([{ name: '[Content_Types].xml', data: Buffer.from('<Types/>') }, { name: 'word/document.xml', data: Buffer.from(xml) }]));
  assert.equal(parsed.title, 'Quarterly Report');
  assert.match(parsed.text, /^# Quarterly Report/);
  assert.match(parsed.text, /Sales & marketing grew\./);
  assert.match(parsed.text, /- First item/);
  assert.match(parsed.text, /Region \| Total/);
  assert.throws(() => extractDocx(Buffer.from('not a zip at all')), /signature/);
});

// ---------- tokens ----------
test('token counting is calibrated and chunking respects token sizes and overlap', () => {
  assert.equal(countTokens(''), 0);
  assert.ok(countTokens('hello world') <= 3);
  const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(50);
  const estimate = countTokens(prose);
  assert.ok(estimate > prose.length / 6 && estimate < prose.length / 2.5, 'estimate ' + estimate);
  assert.notEqual(countTokens(prose, 'nomic-embed-text'), countTokens(prose, 'qwen2.5'));

  const words = (prefix: string) => Array.from({ length: 300 }, (_, i) => `${prefix}${i}`).join(' ') + '.';
  const doc = '# Intro\n\n' + words('alpha') + '\n\n# Details\n\n' + words('omega');
  const chunks = chunkByTokens(doc, { size: 64, overlap: 12 });
  assert.ok(chunks.length > 4);
  assert.ok(chunks.every((c) => c.tokens <= 64), 'every chunk within 64 tokens');
  assert.ok(chunks.some((c) => c.section === 'Intro') && chunks.some((c) => c.section === 'Details'));
  const intro = chunks.filter((c) => c.section === 'Intro');
  for (let i = 1; i < intro.length; i++) {
    const first = intro[i]!.text.split(/\s+/)[0]!;
    assert.ok(intro[i - 1]!.text.split(/\s+/).includes(first), `chunk ${i} starts inside the previous chunk (overlap)`);
  }
  assert.ok(intro.every((c) => c.tokens >= 12), 'no tiny fragments');
});

// ---------- embeddings ----------
test('embedding fallback: model not pulled reports why and search stays keyword-only', async () => {
  const fetchImpl = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }), { status: 200 });
    return new Response(JSON.stringify({ error: 'model "nomic-embed-text" not found, try pulling it first' }), { status: 404 });
  }) as typeof fetch;
  const embeddings = new OllamaEmbeddingService({ baseUrl: 'http://127.0.0.1:11434', fetchImpl });
  const status = await embeddings.status(true);
  assert.equal(status.available, false);
  assert.match(status.reason ?? '', /ollama pull nomic-embed-text/);
  const service = makeService(embeddings);
  const ingest = await service.ingestText({ sourceName: 'a.md', content: 'Vehicle oil change instructions.', collection: 'kb', autoApprove: { by: 't' } });
  assert.equal(ingest.embedded, false);
  const result = await service.retrieveDetailed('vehicle oil', {});
  assert.equal(result.debug.mode, 'keyword-only');
  assert.match(result.debug.reason ?? '', /ollama pull/);
  assert.equal(result.chunks.length, 1);
  assert.throws(() => new OllamaEmbeddingService({ baseUrl: 'http://example.com:11434' }), /loopback/);
});

test('embeddings are batched, cached by content hash and dimension-checked', async () => {
  let calls = 0; let dim = 4;
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    return new Response(JSON.stringify({ embeddings: body.input.map(() => new Array(dim).fill(0.5)) }), { status: 200 });
  }) as typeof fetch;
  const embeddings = new OllamaEmbeddingService({ baseUrl: 'http://127.0.0.1:11434', fetchImpl });
  const texts = Array.from({ length: 20 }, (_, i) => 'text number ' + i);
  assert.equal((await embeddings.embed(texts))?.length, 20);
  assert.equal(calls, 2, '20 texts in batches of 16');
  await embeddings.embed(texts);
  assert.equal(calls, 2, 'second call served from the cache');
  dim = 8;
  assert.equal(await embeddings.embed(['a brand new text']), null, 'dimension change is rejected');
  assert.match(embeddings.lastReason() ?? '', /dimension/);
});

test('orchestrator embeddings stay on local Ollama and fall back on failure', async () => {
  const seen: unknown[] = [];
  const ok = new OrchestratorEmbeddings({ embed: async (input, options) => { seen.push(options); return { vectors: input.map(() => [1, 0]), model: 'nomic-embed-text' }; } });
  assert.equal((await ok.embed(['a', 'b']))?.length, 2);
  assert.deepEqual(seen[0], { containsPrivateData: true, only: { provider: 'ollama', model: process.env.JARVIS_EMBED_MODEL ?? 'nomic-embed-text' } });
  const bad = new OrchestratorEmbeddings({ embed: async () => { throw new Error('all_providers_failed'); } });
  assert.equal(await bad.embed(['a']), null);
  assert.equal((await bad.status()).available, false);
});

// ---------- SQL connector ----------
test('SQL connector is read-only: writes and DDL are rejected; other drivers need approval', async () => {
  for (const bad of ['INSERT INTO t VALUES (1)', 'DROP TABLE t', 'SELECT 1; DELETE FROM t', 'PRAGMA writable_schema=1', 'ATTACH DATABASE \'x\' AS y',
    'WITH x AS (SELECT 1) DELETE FROM t', 'UPDATE t SET a = 1', 'CREATE TABLE z (a)', 'SELECT * FROM t /* */; DROP TABLE t', 'select load_extension(\'evil\')']) {
    assert.throws(() => assertReadOnlySql(bad), /not allowed|single SQL|read-only/, bad);
  }
  assert.doesNotThrow(() => assertReadOnlySql("SELECT id, body FROM notes WHERE body LIKE '%insert into%' -- drop table"));

  const dir = mkdtempSync(join(tmpdir(), 'rag-sql-'));
  try {
    const path = join(dir, 'notes.db');
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, body TEXT); INSERT INTO notes (title, body) VALUES ('Fixture', 'TEMPORARY / TEST DATA');");
    db.close();
    const sql = createSqlConnector('sqlite', path);
    assert.deepEqual(await sql.query('SELECT title FROM notes'), [{ title: 'Fixture' }]);
    await assert.rejects(sql.query("INSERT INTO notes (title) VALUES ('x')"), /read-only/);
    await sql.close();
  } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows may hold the SQLite handle briefly */ } }
  assert.throws(() => createSqlConnector('postgres', 'postgres://localhost/db'), /dependency/);
  assert.throws(() => createSqlConnector('mysql', 'x'), /dependency/);
  assert.throws(() => createSqlConnector('sqlserver', 'x'), /dependency/);
});

// ---------- unified index ----------
function episode(id: string, prompt: string, status: 'approved' | 'pending' | 'rejected'): StoredEpisode {
  return {
    id, status, receivedAt: '2026-01-01T00:00:00Z', keyId: 'k',
    episode: { schemaVersion: 1, source: 'vscode', startedAt: '2026-01-01T00:00:00Z', workspace: 'atlas', prompt, assistantGenerated: false, steps: [] },
  } as StoredEpisode;
}

test('unified index picks up approved items, ignores pending ones and drops revoked ones', async () => {
  const service = makeService();
  const episodes = [episode('ep1', 'Fix the vehicle maintenance scheduler', 'approved'), episode('ep2', 'Pending garden soil experiment', 'pending')];
  const store = { list: (status?: string) => episodes.filter((e) => !status || e.status === status) };
  const notes: IndexItem[] = [{ key: 'n1', title: 'Bread', text: 'Use the oven for baking bread.', type: 'text' }];
  const notesSource: IndexSource = { id: 'notes', label: 'Notes', collection: 'notes', list: () => notes };
  const indexer = new UnifiedIndexer(service, [episodesSource(store), notesSource]);

  let progress = await indexer.run();
  const ep = progress.sources.find((s) => s.source === 'episodes')!;
  assert.equal(ep.state, 'done'); assert.equal(ep.added, 1); assert.equal(ep.total, 1);
  assert.ok((await service.retrieve('vehicle maintenance scheduler')).some((c) => c.meta.type === 'episode'));
  assert.equal(service.control.documents('episodes').length, 1);
  assert.ok((await service.retrieve('garden soil experiment')).every((c) => !c.content.includes('Pending garden')), 'pending never indexed');

  // Incremental: unchanged items cost nothing.
  progress = await indexer.run();
  assert.equal(progress.sources.find((s) => s.source === 'episodes')!.unchanged, 1);

  // Reject the episode and remove the note: both are pruned.
  episodes[0]!.status = 'rejected';
  notes.length = 0;
  progress = await indexer.run();
  assert.equal(progress.sources.find((s) => s.source === 'episodes')!.removed, 1);
  assert.equal(progress.sources.find((s) => s.source === 'notes')!.removed, 1);
  assert.equal((await service.retrieve('vehicle maintenance scheduler')).length, 0);
  assert.equal(await service.store.count(), 0);

  // A failing source is left untouched (no pruning).
  notes.push({ key: 'n2', title: 'Garden', text: 'Water the garden plants.', type: 'text' });
  await indexer.run(['notes']);
  const broken = new UnifiedIndexer(service, [{ id: 'notes', label: 'Notes', collection: 'notes', list: () => { throw new Error('offline'); } }]);
  const failed = await broken.run();
  assert.equal(failed.sources[0]!.state, 'error');
  assert.equal(await service.store.count(), 1);
});
