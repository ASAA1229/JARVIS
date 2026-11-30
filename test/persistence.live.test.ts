/**
 * LIVE verification of Studio owner login and MySQL/MongoDB persistence (PR #109 follow-up).
 *
 * Runs only when JARVIS_LIVE_DB=1. It then REQUIRES real databases and FAILS (never skips) if they are missing:
 *   JARVIS_LIVE_MYSQL_URL      mysql://root:<pw>@127.0.0.1:<port>/jarvis_test_live    (database name must start jarvis_test_)
 *   JARVIS_LIVE_MONGODB_URI    mongodb://127.0.0.1:<port>/
 *   JARVIS_LIVE_MYSQL_CONTAINER / JARVIS_LIVE_MONGO_CONTAINER   disposable docker container names (must start "jrv")
 * The container names are used to stop and start the databases for the "database down" tests.
 * Credentials come from the environment only and are never printed. Without the flag the file registers no tests.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import mysql from 'mysql2/promise';
import { MongoClient } from 'mongodb';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { ColumnCipher } from '../src/storage/columnCipher.js';
import { readPersistenceConfig } from '../src/persistence/config.js';
import { PersistenceMirror, restoreMissingStateFiles } from '../src/persistence/mirror.js';
import { MongoDocStore } from '../src/persistence/mongoStore.js';
import { MySqlStore } from '../src/persistence/mysqlStore.js';
import { JarvisServer } from '../src/server/server.js';
import type { StudioConversation } from '../src/studio/studioStore.js';
import type { ExportBundle } from '../src/storage/repository.js';
import { freePort } from './helpers/freePort.js';

const LIVE = process.env.JARVIS_LIVE_DB === '1';
const TOKEN = 'live-persistence-owner-token-0123456789abcdef';
const dirs: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set when JARVIS_LIVE_DB=1 (see the header of this file)`);
  return v;
}
function container(name: string): string {
  const v = need(name);
  if (!/^jrv[A-Za-z0-9_.-]+$/.test(v)) throw new Error(`${name} must name a disposable container starting with "jrv"`);
  return v;
}
function docker(...args: string[]): void { execFileSync('docker', args, { stdio: 'ignore' }); }
async function waitFor(check: () => Promise<boolean>, label: string, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await check()) return; } catch { /* not ready */ } await sleep(1000); }
  throw new Error(`timed out waiting for ${label}`);
}
const mysqlReady = (url: string) => async () => { const u = new URL(url); const c = await mysql.createConnection({ host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), connectTimeout: 2000, allowPublicKeyRetrieval: true }); await c.query('SELECT 1'); await c.end(); return true; };
const mongoReady = (uri: string) => async () => { const c = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 }); try { await c.connect(); await c.db('admin').command({ ping: 1 }); return true; } finally { await c.close().catch(() => undefined); } };

function connectRefused(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ host, port, timeout: 1500 });
    s.on('connect', () => { s.destroy(); resolve(false); });
    s.on('error', () => resolve(true));
    s.on('timeout', () => { s.destroy(); resolve(true); });
  });
}

const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('live: Studio owner login and device-bound enrollment', { skip: !LIVE && 'set JARVIS_LIVE_DB=1 to run live persistence verification' }, () => {
  async function withServer(run: (base: string, server: JarvisServer, port: number) => Promise<void>): Promise<void> {
    const previous = process.env.JARVIS_OWNER_CONTROL_TOKEN;
    process.env.JARVIS_OWNER_CONTROL_TOKEN = TOKEN;
    const dir = tmp('jarvis-live-login-');
    const port = await freePort();
    const server = new JarvisServer(port, join(dir, 'audit.log'), join(dir, 'devices.json'));
    try { await server.start(); await run(`http://127.0.0.1:${port}`, server, port); }
    finally {
      await server.stop().catch(() => undefined);
      if (previous === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN; else process.env.JARVIS_OWNER_CONTROL_TOKEN = previous;
    }
  }

  test('server accepts owner login only on loopback (no non-loopback interface answers)', async () => {
    await withServer(async (_base, _server, port) => {
      const external = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i!.address);
      for (const address of external) assert.equal(await connectRefused(address, port), true, `${address}:${port} must not accept connections`);
      assert.equal(await connectRefused('127.0.0.1', port), false);
      // A spoofed forwarding header must not change the decision (the check uses the socket address).
      const res = await post(`http://127.0.0.1:${port}`, '/api/owner/login', { ownerToken: TOKEN }, { 'X-Forwarded-For': '8.8.8.8' });
      assert.equal(res.status, 201);
    });
  });

  test('owner login is rate limited: 5 failures lock it, even for the right token', async () => {
    await withServer(async (base) => {
      for (let i = 0; i < 5; i++) assert.equal((await post(base, '/api/owner/login', { ownerToken: `wrong-${i}`.padEnd(TOKEN.length, 'x') })).status, 401);
      assert.equal((await post(base, '/api/owner/login', { ownerToken: TOKEN })).status, 429);
      assert.equal((await post(base, '/api/owner/login', { ownerToken: 'wrong' })).status, 429);
    });
  });

  test('challenge is single use and enrollment is bound to the device key that proves possession', async () => {
    await withServer(async (base, server) => {
      const login = await post(base, '/api/owner/login', { ownerToken: TOKEN });
      assert.equal(login.status, 201);
      const { challengeToken } = await login.json() as { challengeToken: string };
      const keys = CryptoUtil.generateEd25519KeyPair();
      const other = CryptoUtil.generateEd25519KeyPair();
      const name = 'Live Studio browser';
      const proof = (token: string, publicKey: string, privateKey: string) => CryptoUtil.signData(`ENROLLMENT_PROOF:${token}:${name}:${CryptoUtil.sha256(publicKey)}`, privateKey);

      // A proof signed by a different key than the one presented is refused and does NOT burn the challenge.
      const forged = await post(base, '/api/enrollment/redeem', { challengeToken, deviceName: name, publicKey: keys.publicKey, proofSignature: proof(challengeToken, keys.publicKey, other.privateKey) });
      assert.equal(forged.status, 401);

      const ok = await post(base, '/api/enrollment/redeem', { challengeToken, deviceName: name, publicKey: keys.publicKey, proofSignature: proof(challengeToken, keys.publicKey, keys.privateKey) });
      assert.equal(ok.status, 200);
      const enrolled = await ok.json() as { success: boolean; deviceId: string };
      assert.equal(enrolled.success, true);
      assert.equal(server.getService().identity.getDevice(enrolled.deviceId)?.publicKey, keys.publicKey, 'device record holds the enrolled public key');

      // Replay with the same key, and with a second key, both fail.
      const replay = await post(base, '/api/enrollment/redeem', { challengeToken, deviceName: name, publicKey: keys.publicKey, proofSignature: proof(challengeToken, keys.publicKey, keys.privateKey) });
      assert.equal(replay.status, 400);
      const second = await post(base, '/api/enrollment/redeem', { challengeToken, deviceName: name, publicKey: other.publicKey, proofSignature: proof(challengeToken, other.publicKey, other.privateKey) });
      assert.equal(second.status, 400);
    });
  });
});

describe('live: MySQL and MongoDB persistence', { skip: !LIVE && 'set JARVIS_LIVE_DB=1 to run live persistence verification' }, () => {
  const sourceFor = (conversation: StudioConversation, bundle: Partial<ExportBundle> = {}) => ({
    studioConversations: () => [conversation],
    repositoryExport: (): ExportBundle => ({ format: 'jarvis-storage-export', version: 1, schemaVersion: 1, exportedAt: '', memoryItems: [], learningEvents: [], metrics: [], batches: [], approvals: [], ...bundle }),
  });
  const newConversation = (title: string, text: string): StudioConversation => ({ id: randomUUID(), title, createdAt: 1, updatedAt: 2, useForTraining: false, messages: [{ id: randomUUID(), role: 'user', content: text, createdAt: 1 }] });
  const freshConfig = () => {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
    const database = `jarvis_test_${suffix}`;
    const u = new URL(need('JARVIS_LIVE_MYSQL_URL')); u.pathname = '/' + database;
    return { database, config: readPersistenceConfig({ JARVIS_MYSQL_URL: u.href, MONGODB_URI: need('JARVIS_LIVE_MONGODB_URI'), JARVIS_MONGODB_DB: database }) };
  };
  async function cleanup(config: ReturnType<typeof freshConfig>['config']): Promise<void> {
    const my = new MySqlStore(config.mysqlUrl!, TOKEN); const mo = new MongoDocStore(config.mongoUri!, config.mongoDb, TOKEN);
    await my.connect().then(() => my.dropDatabaseForTests()).catch(() => undefined); await my.close().catch(() => undefined);
    await mo.connect().then(() => mo.dropDatabaseForTests()).catch(() => undefined); await mo.close().catch(() => undefined);
  }

  test('AES-256-GCM: database rows hold ciphertext only; tampering, row swapping and the wrong key are detected', async () => {
    const { database, config } = freshConfig();
    const dir = tmp('jarvis-live-aes-'); const statePath = join(dir, 'devices.json');
    writeFileSync(statePath, '{}');
    const secretTitle = 'TITLE-PLAINTEXT-MARKER'; const secretText = 'MESSAGE-PLAINTEXT-MARKER';
    const conversation = newConversation(secretTitle, secretText);
    const memory = { id: 'mem-1', layer: 'long-term', content: 'MEMORY-PLAINTEXT-MARKER', status: 'approved', createdAt: 5, updatedAt: 6 } as unknown as ExportBundle['memoryItems'][number];
    const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log'), sources: sourceFor(conversation, { memoryItems: [memory] }) });
    try {
      const status = await mirror.syncOnce();
      assert.equal(status.mysql, 'up'); assert.equal(status.mongo, 'up');
      const u = new URL(config.mysqlUrl!);
      const conn = await mysql.createConnection({ host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database, allowPublicKeyRetrieval: true });
      const [titleRows] = await conn.query('SELECT id, title_enc FROM studio_conversations'); const [msgRows] = await conn.query('SELECT id, content_enc FROM studio_messages');
      const title = (titleRows as Array<{ id: string; title_enc: string }>)[0]!; const msg = (msgRows as Array<{ id: string; content_enc: string }>)[0]!;
      assert.match(title.title_enc, /^enc1\./); assert.match(msg.content_enc, /^enc1\./);
      assert.ok(!title.title_enc.includes(secretTitle) && !msg.content_enc.includes(secretText), 'no plaintext in MySQL columns');
      // Dump every table to text and look for the markers anywhere.
      for (const table of ['studio_conversations', 'studio_messages', 'state_files', 'approvals', 'ide_captures']) {
        const [rows] = await conn.query(`SELECT * FROM \`${table}\``);
        const dump = JSON.stringify(rows);
        assert.ok(!dump.includes('PLAINTEXT-MARKER'), `${table} leaks plaintext`);
      }
      await conn.end();

      const cipher = new ColumnCipher(TOKEN, 'JARVIS-DB-MYSQL-V1');
      assert.equal(cipher.decrypt(msg.content_enc, `msg.content.${msg.id}`), secretText);
      assert.throws(() => cipher.decrypt(msg.content_enc, 'msg.content.some-other-row'), /auth|Unsupported|decrypt/i, 'AAD binds the ciphertext to its row');
      const parts = msg.content_enc.split('.'); const flipped = Buffer.from(parts[3]!, 'base64url'); flipped[0] = flipped[0]! ^ 1;
      assert.throws(() => cipher.decrypt([parts[0], parts[1], parts[2], flipped.toString('base64url')].join('.'), `msg.content.${msg.id}`), 'tampered ciphertext is rejected');
      assert.throws(() => new ColumnCipher('a-different-owner-token-0123456789abcdefghij', 'JARVIS-DB-MYSQL-V1').decrypt(msg.content_enc, `msg.content.${msg.id}`), 'wrong key is rejected');
      assert.throws(() => new ColumnCipher('short', 'x'), /owner control token/);

      const mongoClient = new MongoClient(config.mongoUri!); await mongoClient.connect();
      const doc = await mongoClient.db(config.mongoDb).collection('memory_items').findOne({ _id: 'mem-1' as never });
      await mongoClient.close();
      assert.ok(doc && typeof doc.payload === 'string' && doc.payload.startsWith('enc1.') && !JSON.stringify(doc).includes('MEMORY-PLAINTEXT-MARKER'), 'Mongo payload is ciphertext');
    } finally { await mirror.stop(); await cleanup(config); }
  });

  test('MySQL backup and restore: lose the data folder, rebuild byte-exact, never overwrite newer local files', async () => {
    const { config } = freshConfig();
    const dir = tmp('jarvis-live-restore-'); const statePath = join(dir, 'devices.json'); const auditPath = join(dir, 'audit.log');
    const blob = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256));
    writeFileSync(statePath, '{"devices":[1]}'); writeFileSync(statePath + '.studio', blob); writeFileSync(auditPath, '{"i":0}\n{"i":1}\n');
    const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath, sources: sourceFor(newConversation('t', 'm')) });
    try {
      assert.equal((await mirror.syncOnce()).mysql, 'up');
      rmSync(statePath); rmSync(statePath + '.studio'); rmSync(auditPath);
      const restored = await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath });
      assert.deepEqual(restored.sort(), ['audit.log', 'devices.json', 'devices.json.studio']);
      assert.deepEqual(readFileSync(statePath + '.studio'), blob);
      assert.equal(readFileSync(auditPath, 'utf8'), '{"i":0}\n{"i":1}\n');
      writeFileSync(statePath, 'newer-local');
      assert.deepEqual(await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath }), []);
      assert.equal(readFileSync(statePath, 'utf8'), 'newer-local');
      // A restore with the wrong owner token cannot corrupt: file bytes are restored unchanged (they carry their own protection).
    } finally { await mirror.stop(); await cleanup(config); }
  });

  test('MongoDB memory persistence: items survive a new process, updates are re-synced, content reads back', async () => {
    const { config } = freshConfig();
    const dir = tmp('jarvis-live-mongo-'); const statePath = join(dir, 'devices.json');
    writeFileSync(statePath, '{}');
    const item = (status: string, updatedAt: number) => ({ id: 'mem-42', layer: 'long-term', content: 'owner prefers dark mode', status, createdAt: 10, updatedAt }) as unknown as ExportBundle['memoryItems'][number];
    let current = item('pending', 11);
    const make = () => new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log'), sources: { repositoryExport: () => ({ format: 'jarvis-storage-export', version: 1, schemaVersion: 1, exportedAt: '', memoryItems: [current], learningEvents: [], metrics: [], batches: [], approvals: [] }) } });
    const a = make();
    const reader = new MongoDocStore(config.mongoUri!, config.mongoDb, TOKEN);
    try {
      // A database that is still starting is retried on the next sync pass (that is the product behaviour); allow a few passes.
      let first = await a.syncOnce();
      for (let pass = 0; pass < 4 && first.mongo !== 'up'; pass++) first = await a.syncOnce();
      assert.equal(first.mongo, 'up');
      await a.stop();
      await reader.connect();
      assert.deepEqual((await reader.list('memory_items')).map((x) => (x.content as { status: string }).status), ['pending']);
      current = item('approved', 12);
      const b = make(); await b.syncOnce(); await b.stop();
      const listed = await reader.list('memory_items');
      assert.equal(listed.length, 1, 'same id is replaced, not duplicated');
      assert.equal((listed[0]!.content as { status: string; content: string }).status, 'approved');
      assert.equal((listed[0]!.content as { content: string }).content, 'owner prefers dark mode');
    } finally { await reader.close().catch(() => undefined); await a.stop().catch(() => undefined); await cleanup(config); }
  });

  test('MongoDB down: local files stay authoritative, sync reports down without throwing, and catches up on recovery', async () => {
    const mongoName = container('JARVIS_LIVE_MONGO_CONTAINER');
    const { config } = freshConfig();
    const dir = tmp('jarvis-live-mongodown-'); const statePath = join(dir, 'devices.json');
    writeFileSync(statePath, '{"v":1}'); writeFileSync(statePath + '.studio', 'chat-bytes');
    let items: ExportBundle['memoryItems'] = [];
    const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log'),
      sources: { repositoryExport: () => ({ format: 'jarvis-storage-export', version: 1, schemaVersion: 1, exportedAt: '', memoryItems: items, learningEvents: [], metrics: [], batches: [], approvals: [] }) } });
    try {
      assert.equal((await mirror.syncOnce()).mongo, 'up');
      docker('stop', mongoName);
      items = [{ id: 'mem-offline', layer: 'long-term', content: 'written while mongo was down', status: 'approved', createdAt: 1, updatedAt: 1 } as unknown as ExportBundle['memoryItems'][number]];
      writeFileSync(statePath + '.studio', 'chat-bytes-v2');
      const down = await mirror.syncOnce();
      assert.equal(down.mongo, 'down'); assert.match(down.lastError ?? '', /^mongo:/); assert.ok(!JSON.stringify(down).includes('mongodb://'));
      assert.equal(down.mysql, 'up', 'MySQL keeps working while Mongo is down');
      assert.equal(readFileSync(statePath + '.studio', 'utf8'), 'chat-bytes-v2', 'local file untouched');
      docker('start', mongoName);
      await waitFor(mongoReady(config.mongoUri!), 'MongoDB');
      const up = await mirror.syncOnce();
      assert.equal(up.mongo, 'up');
      const reader = new MongoDocStore(config.mongoUri!, config.mongoDb, TOKEN); await reader.connect();
      assert.deepEqual((await reader.list('memory_items')).map((x) => x.id), ['mem-offline'], 'catch-up wrote what was missed');
      await reader.close();
    } finally { try { docker('start', mongoName); } catch { /* already running */ } await mirror.stop().catch(() => undefined); await waitFor(mongoReady(config.mongoUri!), 'MongoDB (cleanup)').catch(() => undefined); await cleanup(config); }
  });

  test('MySQL down: sync reports down without throwing, restore at startup skips cleanly, catches up on recovery', async () => {
    const mysqlName = container('JARVIS_LIVE_MYSQL_CONTAINER');
    const { config } = freshConfig();
    const dir = tmp('jarvis-live-mysqldown-'); const statePath = join(dir, 'devices.json'); const auditPath = join(dir, 'audit.log');
    writeFileSync(statePath, '{"v":1}');
    const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath });
    try {
      assert.equal((await mirror.syncOnce()).mysql, 'up');
      docker('stop', mysqlName);
      writeFileSync(statePath, '{"v":2}');
      const down = await mirror.syncOnce();
      assert.equal(down.mysql, 'down'); assert.ok(!JSON.stringify(down).includes('mysql://'));
      assert.equal(down.mongo, 'up', 'MongoDB keeps working while MySQL is down');
      assert.equal(readFileSync(statePath, 'utf8'), '{"v":2}');
      const logs: string[] = [];
      assert.deepEqual(await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath: join(dir, 'other.json'), auditPath, log: (m) => logs.push(m) }), []);
      assert.match(logs.join('\n'), /restore skipped/);
      assert.ok(!logs.join('\n').includes('root:'), 'no credentials in logs');
      docker('start', mysqlName);
      await waitFor(mysqlReady(config.mysqlUrl!), 'MySQL');
      assert.equal((await mirror.syncOnce()).mysql, 'up');
      const store = new MySqlStore(config.mysqlUrl!, TOKEN); await store.connect();
      assert.equal((await store.getFile('devices.json'))?.toString(), '{"v":2}', 'change made during the outage was uploaded');
      await store.close();
    } finally { try { docker('start', mysqlName); } catch { /* already running */ } await mirror.stop().catch(() => undefined); await waitFor(mysqlReady(config.mysqlUrl!), 'MySQL (cleanup)').catch(() => undefined); await cleanup(config); }
  });
});
