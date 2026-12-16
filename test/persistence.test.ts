import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { spawnSync } from 'node:child_process';
import { freePort } from './helpers/freePort.js';
import { JarvisServer } from '../src/server/server.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission } from '../src/core/types.js';
import { loadLocalEnvironmentFile } from '../src/config/runtimeConfig.js';
import { readPersistenceConfig, safeDbError } from '../src/persistence/config.js';
import { isMirroredStateFile, PersistenceMirror, restoreMissingStateFiles } from '../src/persistence/mirror.js';
import { MySqlStore } from '../src/persistence/mysqlStore.js';
import { MongoDocStore } from '../src/persistence/mongoStore.js';
import { PostgresStore } from '../src/persistence/postgresStore.js';
import type { StudioConversation } from '../src/studio/studioStore.js';
import type { StoredEpisode } from '../src/learning/episodeStore.js';

const TOKEN = 'persistence-test-owner-token-0123456789abcdef';
const dirs: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('persistence config: validates names, keeps credentials out of error text', () => {
  assert.deepEqual(readPersistenceConfig({}), { mongoDb: 'jarvis', syncIntervalMs: 15000 });
  const cfg = readPersistenceConfig({
    JARVIS_POSTGRES_URL: 'postgresql://u:pw@127.0.0.1:5433/jarvis',
    JARVIS_MYSQL_URL: 'mysql://u:pw@127.0.0.1:3306/jarvis',
    MONGODB_URI: 'mongodb://localhost:27017/',
  });
  assert.equal(cfg.postgresUrl, 'postgresql://u:pw@127.0.0.1:5433/jarvis');
  assert.equal(cfg.mysqlUrl, 'mysql://u:pw@127.0.0.1:3306/jarvis');
  assert.throws(() => readPersistenceConfig({ JARVIS_POSTGRES_URL: 'mysql://u:pw@h/db' }), /postgres:\/\//);
  assert.throws(() => readPersistenceConfig({ JARVIS_POSTGRES_URL: 'postgres://u:pw@h/db;drop' }), /database/);
  assert.throws(() => readPersistenceConfig({ JARVIS_MYSQL_URL: 'postgres://u:pw@h/db' }), /mysql:\/\//);
  assert.throws(() => readPersistenceConfig({ JARVIS_MYSQL_URL: 'mysql://u:pw@h/db;drop' }), /database/);
  assert.throws(() => readPersistenceConfig({ JARVIS_MONGODB_DB: 'a b' }), /JARVIS_MONGODB_DB/);
  try { readPersistenceConfig({ JARVIS_MYSQL_URL: 'not a url with secret-pw' }); assert.fail('should throw'); }
  catch (error) { assert.ok(!String((error as Error).message).includes('secret-pw')); }
  const withCode = Object.assign(new Error('connect ECONNREFUSED mysql://root:secret@x'), { code: 'ECONNREFUSED' });
  assert.equal(safeDbError(withCode), 'ECONNREFUSED');
  assert.equal(safeDbError(new Error('mysql://root:secret@x')), 'Error');
  assert.equal(safeDbError(new Error('Query read timeout')), 'TIMEOUT');
  assert.equal(safeDbError(new Error('timeout exceeded when trying to connect')), 'TIMEOUT');
  assert.equal(safeDbError(new Error('Connection terminated due to connection timeout')), 'TIMEOUT');
  assert.equal(safeDbError(new Error('connect timed out to postgresql://u:secret@h/db')), 'TIMEOUT');
});

test('database health probes run independently and redact failed connection details', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/db-health-check.mjs'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      JARVIS_POSTGRES_URL: 'postgresql://health-probe:sentinel@127.0.0.1:1/jarvis',
      JARVIS_MYSQL_URL: '',
      MONGODB_URI: '',
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).databases.postgres.startsWith('down:'), true);
  assert.equal(JSON.parse(result.stdout).databases.mysql, 'not_configured');
  assert.equal(JSON.parse(result.stdout).databases.mongodb, 'not_configured');
  assert.doesNotMatch(result.stdout, /health-probe|sentinel|postgresql:\/\//);
});

test('mirrored state files: only this install, never temp, sqlite or path tricks', () => {
  assert.equal(isMirroredStateFile('devices.json', 'devices.json', 'audit.log'), true);
  assert.equal(isMirroredStateFile('devices.json.studio', 'devices.json', 'audit.log'), true);
  assert.equal(isMirroredStateFile('audit.log', 'devices.json', 'audit.log'), true);
  assert.equal(isMirroredStateFile('devices.json.sqlite', 'devices.json', 'audit.log'), false);
  assert.equal(isMirroredStateFile('devices.json.studio.tmp-abc', 'devices.json', 'audit.log'), false);
  assert.equal(isMirroredStateFile('other.json', 'devices.json', 'audit.log'), false);
  assert.equal(isMirroredStateFile('../devices.json.x', 'devices.json', 'audit.log'), false);
});

// A configured database that is briefly slow to accept (busy host, parallel suites) must not silently turn the
// round-trip tests into skips, so the probe tries a few times before giving up.
async function reachable(port: number, attempts = 3): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await probe(port)) return true;
    await new Promise((r) => setTimeout(r, 500 * (i + 1)));
  }
  return false;
}

async function probe(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port, timeout: 5000 }, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
  });
}

test('unreachable databases never block or lose local data (fallback to files)', async () => {
  const dir = tmp('jarvis-persist-down-');
  const statePath = join(dir, 'devices.json');
  writeFileSync(statePath + '.studio', 'local-chat-bytes');
  const dead = await freePort();
  const config = readPersistenceConfig({ JARVIS_MYSQL_URL: `mysql://root:pw@127.0.0.1:${dead}/jarvis_test_down`, MONGODB_URI: `mongodb://127.0.0.1:${dead}/` });
  const logs: string[] = [];
  const restored = await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log'), log: (m) => logs.push(m) });
  assert.deepEqual(restored, []);
  const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log'), log: (m) => logs.push(m) });
  const status = await mirror.syncOnce();
  assert.equal(status.mysql, 'down');
  assert.equal(status.mongo, 'down');
  assert.equal(readFileSync(statePath + '.studio', 'utf8'), 'local-chat-bytes');
  assert.ok(!logs.join('\n').includes('pw@'), 'logs must not contain credentials');
  assert.ok(!JSON.stringify(status).includes('pw@'));
  await mirror.stop();
});

test('unreachable PostgreSQL never blocks or loses local data', async () => {
  const dir = tmp('jarvis-postgres-down-');
  const statePath = join(dir, 'devices.json');
  writeFileSync(statePath, '{"local":true}');
  const dead = await freePort();
  const config = readPersistenceConfig({ JARVIS_POSTGRES_URL: `postgresql://probe:pw@127.0.0.1:${dead}/jarvis_test_down` });
  const mirror = new PersistenceMirror({ config, ownerControlToken: TOKEN, statePath, auditPath: join(dir, 'audit.log') });
  const status = await mirror.syncOnce();
  assert.equal(status.postgres, 'down');
  assert.equal(readFileSync(statePath, 'utf8'), '{"local":true}');
  await mirror.stop();
});

// Integration test uses the owner's local databases (credentials come from the gitignored .env, never from code);
// it creates and drops a throwaway jarvis_test_* database and skips when they are not configured or not running.
try { loadLocalEnvironmentFile(); } catch { /* no usable .env */ }
// Only the database settings are wanted here. Host-specific settings of the live server on this machine would make the
// servers these tests start bind its LAN address (EADDRINUSE) or change the owner sign-in options they assert on.
for (const name of ['JARVIS_LAN_HOST', 'JARVIS_LAN_PORT', 'JARVIS_LAN_TLS_CERT', 'JARVIS_LAN_TLS_KEY', 'JARVIS_OWNER_PHONE']) delete process.env[name];
const postgresBase = process.env.JARVIS_POSTGRES_URL ? new URL(process.env.JARVIS_POSTGRES_URL) : undefined;
const mysqlBase = process.env.JARVIS_MYSQL_URL ? new URL(process.env.JARVIS_MYSQL_URL) : undefined;
const mongoBase = process.env.MONGODB_URI;
const postgresUp = Boolean(postgresBase) && await reachable(Number(postgresBase!.port || 5432));
const mysqlUp = Boolean(mysqlBase) && await reachable(Number(mysqlBase!.port || 3306));
const mongoUp = Boolean(mongoBase) && await reachable(Number(new URL(mongoBase!).port || 27017));
const postgresMongoSkip = !postgresBase ? 'JARVIS_POSTGRES_URL is not configured'
  : !postgresUp ? 'PostgreSQL TCP endpoint is not reachable'
  : !mongoBase ? 'MONGODB_URI is not configured'
  : !mongoUp ? 'MongoDB TCP endpoint is not reachable'
  : false;
const mysqlMongoSkip = !mysqlBase ? 'JARVIS_MYSQL_URL is not configured'
  : !mysqlUp ? 'MySQL TCP endpoint is not reachable'
  : !mongoBase ? 'MONGODB_URI is not configured'
  : !mongoUp ? 'MongoDB TCP endpoint is not reachable'
  : false;

test('PostgreSQL + MongoDB round trip stores and restores supported JARVIS state', { skip: postgresMongoSkip }, async () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const database = `jarvis_test_${suffix}`;
  const postgresUrl = new URL(postgresBase!.href);
  postgresUrl.pathname = `/${database}`;
  const config = readPersistenceConfig({
    JARVIS_POSTGRES_URL: postgresUrl.href,
    MONGODB_URI: mongoBase!,
    JARVIS_MONGODB_DB: database,
  });
  const dir = tmp('jarvis-persist-postgres-');
  const statePath = join(dir, 'devices.json');
  const auditPath = join(dir, 'audit.log');
  const approvalPath = `${statePath}.approvals`;
  const stateBytes = Buffer.from('{"devices":[]}');
  const grantBytes = Buffer.from('integrity-protected-app-launch-grants');
  const auditBytes = Buffer.from('{"index":0}\n');
  writeFileSync(statePath, stateBytes);
  writeFileSync(approvalPath, grantBytes);
  writeFileSync(auditPath, auditBytes);
  const conversation: StudioConversation = {
    id: randomUUID(), title: 'Private conversation', createdAt: 1, updatedAt: 2, useForTraining: false,
    messages: [{ id: randomUUID(), role: 'user', content: 'private message text', createdAt: 1 }],
  };
  const episode = {
    id: 'ep-postgres', receivedAt: new Date(1000).toISOString(), status: 'approved', keyId: 'key-1',
    episode: { id: 'ep-postgres', source: 'vscode', prompt: 'private prompt', steps: [] },
  } as unknown as StoredEpisode;
  const mirror = new PersistenceMirror({
    config, ownerControlToken: TOKEN, statePath, auditPath,
    sources: {
      studioConversations: () => [conversation],
      episodes: () => [episode],
      repositoryExport: () => ({
        format: 'jarvis-storage-export', version: 1, schemaVersion: 1, exportedAt: '',
        memoryItems: [], learningEvents: [], metrics: [], batches: [],
        approvals: [{ id: 'approval-1', queue: 'learning', itemId: 'ep-postgres', status: 'approved', summary: 'owner approval', createdAt: 5 }],
      }),
    },
  });
  const postgres = new PostgresStore(config.postgresUrl!, TOKEN);
  const mongo = new MongoDocStore(config.mongoUri!, config.mongoDb, TOKEN);
  try {
    const status = await mirror.syncOnce();
    assert.equal(status.postgres, 'up', String(status.lastError));
    assert.equal(status.mongo, 'up', String(status.lastError));

    await postgres.connect();
    await mongo.connect();
    assert.equal(await postgres.schemaVersion(), 1);
    assert.equal((await postgres.listConversations())[0]?.title, 'Private conversation');
    assert.equal((await postgres.listMessages(conversation.id))[0]?.content, 'private message text');
    assert.equal(await postgres.countApprovals(), 1);
    assert.equal((await postgres.listCaptures())[0]?.prompt, 'private prompt');
    assert.equal((await mongo.list('episodes'))[0]?.id, 'ep-postgres');
    assert.ok((await postgres.listFiles()).includes('devices.json.approvals'));

    const again = await mirror.syncOnce();
    assert.equal(again.synced.files, status.synced.files);
    rmSync(statePath);
    rmSync(approvalPath);
    rmSync(auditPath);
    const restored = await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath });
    assert.deepEqual(restored.sort(), ['audit.log', 'devices.json', 'devices.json.approvals']);
    assert.deepEqual(readFileSync(statePath), stateBytes);
    assert.deepEqual(readFileSync(approvalPath), grantBytes);
    assert.deepEqual(readFileSync(auditPath), auditBytes);
  } finally {
    await mirror.stop();
    await postgres.dropDatabaseForTests().catch(() => undefined);
    await mongo.dropDatabaseForTests().catch(() => undefined);
    await postgres.close().catch(() => undefined);
    await mongo.close().catch(() => undefined);
  }
});

test('MySQL + MongoDB round trip: migrate, sync, lose local files, restore, read history back', { skip: mysqlMongoSkip }, async () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const database = `jarvis_test_${suffix}`;
  const config = readPersistenceConfig({ JARVIS_MYSQL_URL: (() => { const u = new URL(mysqlBase!.href); u.pathname = '/' + database; return u.href; })(), MONGODB_URI: mongoBase!, JARVIS_MONGODB_DB: database });
  const dir = tmp('jarvis-persist-up-');
  const statePath = join(dir, 'devices.json');
  const auditPath = join(dir, 'audit.log');
  const studioBytes = Buffer.from('encrypted-studio-file-bytes');
  writeFileSync(statePath, '{"devices":[]}');
  writeFileSync(statePath + '.studio', studioBytes);
  writeFileSync(auditPath, '{"index":0}\n');
  const conversation: StudioConversation = {
    id: randomUUID(), title: 'Secret plan', createdAt: 1, updatedAt: 2, useForTraining: false,
    messages: [{ id: randomUUID(), role: 'user', content: 'pasted multi\nline code', createdAt: 1 }],
  };
  const episode = { id: 'ep-1', receivedAt: new Date(1000).toISOString(), status: 'approved', keyId: 'k1', episode: { id: 'ep-1', source: 'vscode', prompt: 'fix bug', steps: [] } } as unknown as StoredEpisode;
  const mirror = new PersistenceMirror({
    config, ownerControlToken: TOKEN, statePath, auditPath,
    sources: {
      studioConversations: () => [conversation], episodes: () => [episode],
      repositoryExport: () => ({
        format: 'jarvis-storage-export', version: 1, schemaVersion: 1, exportedAt: '', memoryItems: [], learningEvents: [], metrics: [], batches: [],
        approvals: [{ id: 'a1', queue: 'learning', itemId: 'ep-1', status: 'approved', summary: 'approve ep-1', createdAt: 5 }],
      }),
    },
  });
  const mysql = new MySqlStore(config.mysqlUrl!, TOKEN);
  const mongo = new MongoDocStore(config.mongoUri!, config.mongoDb, TOKEN);
  try {
    const status = await mirror.syncOnce();
    assert.equal(status.mysql, 'up');
    assert.equal(status.mongo, 'up');

    await mysql.connect();
    await mongo.connect();
    assert.equal(await mysql.schemaVersion(), 1);
    const conversations = await mysql.listConversations();
    assert.equal(conversations[0]?.title, 'Secret plan');
    assert.equal((await mysql.listMessages(conversation.id))[0]?.content, 'pasted multi\nline code');
    assert.equal(await mysql.countApprovals(), 1);
    assert.equal((await mysql.listCaptures())[0]?.prompt, 'fix bug');
    assert.equal((await mongo.list('episodes'))[0]?.id, 'ep-1');

    // A second pass with nothing changed uploads nothing new.
    const again = await mirror.syncOnce();
    assert.equal(again.synced.files, status.synced.files);

    // Lose the local data folder files; the next start restores them from MySQL.
    rmSync(statePath + '.studio'); rmSync(statePath); rmSync(auditPath);
    const restored = await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath });
    assert.deepEqual(restored.sort(), ['audit.log', 'devices.json', 'devices.json.studio']);
    assert.deepEqual(readFileSync(statePath + '.studio'), studioBytes);

    // Restore never overwrites an existing local file.
    writeFileSync(statePath + '.studio', 'newer-local');
    assert.deepEqual(await restoreMissingStateFiles({ config, ownerControlToken: TOKEN, statePath, auditPath }), []);
    assert.equal(readFileSync(statePath + '.studio', 'utf8'), 'newer-local');
  } finally {
    await mirror.stop();
    await mysql.dropDatabaseForTests().catch(() => undefined);
    await mongo.dropDatabaseForTests().catch(() => undefined);
    await mysql.close().catch(() => undefined);
    await mongo.close().catch(() => undefined);
  }
});

test('Studio owner login: token (loopback) issues a single-use device challenge; wrong token and replay are refused', async () => {
  const previous = process.env.JARVIS_OWNER_CONTROL_TOKEN;
  process.env.JARVIS_OWNER_CONTROL_TOKEN = TOKEN;
  const dir = tmp('jarvis-owner-login-');
  const port = await freePort();
  const server = new JarvisServer(port, join(dir, 'audit.log'), join(dir, 'devices.json'));
  try {
    await server.start();
    const base = `http://127.0.0.1:${port}`;
    const probe = await (await fetch(`${base}/api/owner/login`)).json() as { available: boolean; totpRequired: boolean; phoneLogin: boolean };
    assert.deepEqual(probe, { available: true, totpRequired: false, phoneLogin: false });

    const bad = await fetch(`${base}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ownerToken: 'x'.repeat(TOKEN.length) }) });
    assert.equal(bad.status, 401);
    const missing = await fetch(`${base}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(missing.status, 401);

    const ok = await fetch(`${base}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ownerToken: TOKEN }) });
    assert.equal(ok.status, 201);
    const { challengeToken } = await ok.json() as { challengeToken: string };
    const keys = CryptoUtil.generateEd25519KeyPair();
    const enrolled = server.getService().identity.enrollDevice(challengeToken, 'Studio browser', keys.publicKey, 'Browser');
    assert.equal(enrolled.success, true);
    const device = server.getService().identity.getDevice(enrolled.deviceId!);
    assert.ok(device?.permissions.includes(Permission.DEVICE_MANAGE));
    // Single use: the same challenge cannot enroll a second device.
    assert.equal(server.getService().identity.enrollDevice(challengeToken, 'Again', CryptoUtil.generateEd25519KeyPair().publicKey, 'Browser').success, false);
    assert.equal(existsSync(join(dir, 'audit.log')), true);
  } finally {
    await server.stop().catch(() => undefined);
    if (previous === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN; else process.env.JARVIS_OWNER_CONTROL_TOKEN = previous;
    mkdirSync(dir, { recursive: true });
  }
});

test('Studio phone sign-in: WhatsApp code to the owner number issues a device challenge; sign-out revokes the device', async () => {
  const saved = Object.fromEntries(['JARVIS_OWNER_CONTROL_TOKEN', 'JARVIS_OWNER_PHONE', 'WHATSAPP_BRIDGE_PORT', 'JARVIS_WHATSAPP_TOKEN_FILE'].map((name) => [name, process.env[name]]));
  const dir = tmp('jarvis-phone-login-');
  const tokenFile = join(dir, 'bridge.token');
  writeFileSync(tokenFile, 'bridge-secret');
  const delivered: Array<{ recipient: string; message: string; token: unknown }> = [];
  const { createServer } = await import('node:http');
  const bridge = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      delivered.push({ ...JSON.parse(raw), token: req.headers['x-jarvis-bridge-token'] });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true }));
    });
  });
  const bridgePort = await freePort();
  await new Promise<void>((resolve) => bridge.listen(bridgePort, '127.0.0.1', resolve));
  process.env.JARVIS_OWNER_CONTROL_TOKEN = TOKEN;
  process.env.JARVIS_OWNER_PHONE = '+91 93917 32446';
  process.env.WHATSAPP_BRIDGE_PORT = String(bridgePort);
  process.env.JARVIS_WHATSAPP_TOKEN_FILE = tokenFile;
  const port = await freePort();
  const server = new JarvisServer(port, join(dir, 'audit.log'), join(dir, 'devices.json'));
  try {
    await server.start();
    const base = `http://127.0.0.1:${port}`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(((await (await fetch(`${base}/api/owner/login`)).json()) as { phoneLogin: boolean }).phoneLogin, true);

    const stranger = await post('/api/owner/login/phone/request', { phone: '+1 555 000 1111' });
    assert.equal(stranger.status, 202, 'same answer for any number');
    assert.equal(delivered.length, 0);
    assert.equal((await post('/api/owner/login/phone/request', { phone: '+91 93917 32446' })).status, 202);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.recipient, '919391732446');
    assert.equal(delivered[0]!.token, 'bridge-secret');
    const code = /^(\d{6}) /.exec(delivered[0]!.message)![1]!;
    assert.equal((await post('/api/owner/login/phone/verify', { phone: '919391732446', code: code === '000000' ? '111111' : '000000' })).status, 401);
    const ok = await post('/api/owner/login/phone/verify', { phone: '919391732446', code });
    assert.equal(ok.status, 201);
    const { challengeToken } = await ok.json() as { challengeToken: string };
    assert.equal((await post('/api/owner/login/phone/verify', { phone: '919391732446', code })).status, 401, 'code is single use');

    const identity = server.getService().identity;
    const keys = CryptoUtil.generateEd25519KeyPair();
    const enrolled = identity.enrollDevice(challengeToken, 'Phone browser', keys.publicKey, 'Browser');
    assert.equal(enrolled.success, true);
    const timestamp = Date.now();
    const nonce = randomUUID().replace(/-/g, '');
    const session = identity.createSession(enrolled.deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, keys.privateKey), timestamp, nonce);
    assert.equal(session.success, true);

    const body = {};
    const at = Date.now();
    const requestNonce = randomUUID().replace(/-/g, '');
    const canonical = CryptoUtil.buildCanonicalRequestString('POST', '/api/session/sign-out', session.sessionId!, at, requestNonce, body);
    const signOut = await fetch(`${base}/api/session/sign-out`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'x-session-id': session.sessionId!, 'x-request-timestamp': String(at),
        'x-request-nonce': requestNonce, 'x-request-signature': CryptoUtil.signData(canonical, keys.privateKey),
      },
      body: JSON.stringify(body),
    });
    assert.equal(signOut.status, 200);
    assert.equal(identity.validateDeviceSession(session.sessionId!).valid, false);
    const again = Date.now();
    const againNonce = randomUUID().replace(/-/g, '');
    assert.equal(identity.createSession(enrolled.deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${again}:${againNonce}`, keys.privateKey), again, againNonce).success, false, 'a signed-out device cannot sign back in');
  } finally {
    await server.stop().catch(() => undefined);
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    mkdirSync(dir, { recursive: true });
  }
});

test('Studio page: owner sign-in form present and the composer no longer hard-truncates pasted text', () => {
  const html = readFileSync(join(process.cwd(), 'src', 'studio', 'index.html'), 'utf8');
  assert.match(html, /id="login-form"/);
  assert.match(html, /id="login-token" type="password"/);
  assert.doesNotMatch(html, /<textarea id="prompt"[^>]*maxlength/);
  assert.match(readFileSync(join(process.cwd(), 'src', 'studio', 'studio.js'), 'utf8'), /addEventListener\('paste'/);
});
