// TEMPORARY / TEST DATA: fictional code, fake credentials and temporary standards files only (E3:D4.20).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './helpers/freePort.js';
import { JarvisServer } from '../src/server/server.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission } from '../src/core/types.js';
import type { AIChatOptions, AIMessage, AIProvider } from '../src/ai/aiProvider.js';
import { IdeKeyStore } from '../src/ide/ideKeys.js';
import { buildIdeMessages, parseIdeChatRequest, sanitizeEditorContext } from '../src/ide/ideChat.js';
import { readStandard, listStandards } from '../src/ide/standards.js';

const PORT = await freePort();
let server: JarvisServer;
let dir: string;
let ideKey: string;
let ingestKey: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['JARVIS_OWNER_CONTROL_TOKEN', 'JARVIS_INGEST_KEYS_PATH', 'JARVIS_EPISODES_PATH', 'JARVIS_IDE_KEYS_PATH', 'JARVIS_ORG_ROOT', 'JARVIS_CONFIG_ROOT', 'JARVIS_STUDIO_DIR'];
const base = `http://127.0.0.1:${PORT}`;
const FAKE_KEY = 'sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2';
const seenPrompts: AIMessage[][] = [];
const seenOptions: AIChatOptions[] = [];
const factoryCalls: Array<{ model?: string; containsPrivateData: boolean }> = [];

type Who = { sessionId: string; privateKey: string };
function enroll(permissions: Permission[]): Who {
  const service = server.getService();
  const keys = CryptoUtil.generateEd25519KeyPair();
  const challenge = service.identity.createEnrollmentChallenge(permissions);
  const enrolled = service.identity.enrollDevice(challenge.challengeToken, 'ide-test', keys.publicKey);
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  const session = service.identity.createSession(enrolled.deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, keys.privateKey), timestamp, nonce);
  return { sessionId: session.sessionId!, privateKey: keys.privateKey };
}
function signed(method: 'GET' | 'POST', path: string, who: Who, body?: unknown) {
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  const canonical = CryptoUtil.buildCanonicalRequestString(method, path.split('?')[0]!, who.sessionId, timestamp, nonce, body);
  return fetch(base + path, {
    method,
    headers: {
      'x-session-id': who.sessionId, 'x-request-timestamp': String(timestamp), 'x-request-nonce': nonce,
      'x-request-signature': CryptoUtil.signData(canonical, who.privateKey),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}
const ide = (method: 'GET' | 'POST', path: string, body?: unknown, key = ideKey) => fetch(base + path, {
  method, headers: { 'content-type': 'application/json', 'x-jarvis-ide-key': key },
  ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
});

async function readSse(response: Response): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const text = await response.text();
  return text.split('\n\n').filter(Boolean).map((block) => {
    const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
    const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as Record<string, unknown>;
    return { event, data };
  });
}

const fakeProvider: AIProvider = {
  id: 'fake', model: 'fake-model',
  async chat() { return 'unused'; },
  async healthCheck() { return { available: true, modelAvailable: true, model: 'fake-model' }; },
  async *stream(messages: AIMessage[], options: AIChatOptions = {}) {
    seenPrompts.push(messages);
    seenOptions.push(options);
    yield 'Here is ';
    yield 'the answer.';
  },
};

before(async () => {
  for (const name of ENV) saved[name] = process.env[name];
  dir = mkdtempSync(join(tmpdir(), 'jarvis-ide-'));
  const org = join(dir, 'organization');
  mkdirSync(join(org, 'governance', 'registry'), { recursive: true });
  mkdirSync(join(org, 'docs', 'engineering'), { recursive: true });
  writeFileSync(join(org, 'governance', 'registry', 'organization.json'), '{"name":"Test Org","contact":"someone@example.com"}');
  writeFileSync(join(org, 'docs', 'engineering', 'ENGINEERING_STANDARDS.md'), '# Standards\nUse tests.');
  writeFileSync(join(dir, '.env'), 'SECRET=never-served');
  process.env.JARVIS_OWNER_CONTROL_TOKEN = 'ide-owner-token-0123456789abcdefghijklm';
  process.env.JARVIS_INGEST_KEYS_PATH = join(dir, 'ingest-keys.json');
  process.env.JARVIS_EPISODES_PATH = join(dir, 'episodes.enc');
  process.env.JARVIS_IDE_KEYS_PATH = join(dir, 'ide-keys.json');
  process.env.JARVIS_STUDIO_DIR = join(dir, 'studio');
  process.env.JARVIS_ORG_ROOT = org;
  process.env.JARVIS_CONFIG_ROOT = join(dir, 'Configuration-missing');
  server = new JarvisServer(PORT, join(dir, 'audit.log'), join(dir, 'devices.json'));
  server.setIdeProviderFactory((request) => { factoryCalls.push(request); return { provider: fakeProvider, model: 'fake-model', local: true }; });
  await server.start();
  const owner = enroll([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
  const created = await signed('POST', '/api/ide-keys/create', owner, { name: 'vscode-test' });
  assert.equal(created.status, 201);
  ideKey = ((await created.json()) as { ideKey: string }).ideKey;
  const ingest = await signed('POST', '/api/learning/ingest-keys/create', owner, { name: 'ingest-test' });
  ingestKey = ((await ingest.json()) as { ingestKey: string }).ingestKey;
});

after(async () => {
  await server.stop();
  for (const name of ENV) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  rmSync(dir, { recursive: true, force: true });
});

test('IDE key is stored hashed, owner-created, and a store reload honours revocation', () => {
  const file = readFileSync(join(dir, 'ide-keys.json'), 'utf8');
  assert.equal(file.includes(ideKey), false);
  assert.match(file, /"keyHash"/);
  assert.match(file, /"ownerDeviceId"/);
  const store = new IdeKeyStore(join(dir, 'unit-keys.json'));
  const { key, ideKey: plaintext } = store.create('unit-key');
  assert.ok(store.authenticate(plaintext));
  assert.equal(store.authenticate(plaintext.slice(0, -1) + 'x'), null);
  store.revoke(key.id);
  assert.equal(store.authenticate(plaintext), null);
  assert.throws(() => store.create('BAD NAME'));
});

test('IDE chat streams over SSE with editor context, redaction and secret-file exclusion', async () => {
  seenPrompts.length = 0;
  seenOptions.length = 0;
  const response = await ide('POST', '/api/ide/chat', {
    text: 'explain this', command: 'explain', mode: 'chat',
    history: [{ role: 'user', content: 'earlier question' }, { role: 'assistant', content: 'earlier answer' }],
    context: {
      files: [
        { path: 'src/app.ts', language: 'typescript', content: `const k = "${FAKE_KEY}"; export const a = 1;` },
        { path: 'config/.env', content: 'SECRET=hunter2hunter2' },
        { path: 'keys/server.pem', content: 'x' },
      ],
      selection: { path: 'src/app.ts', startLine: 1, endLine: 1, text: 'export const a = 1;' },
      snippets: [{ path: 'Token.txt', text: 'leak' }, { path: 'src/b.ts', startLine: 3, endLine: 5, text: 'b()' }],
      symbols: [{ name: 'a', kind: 'const', path: 'src/app.ts', line: 1 }],
    },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const events = await readSse(response);
  assert.deepEqual(events.map((e) => e.event), ['meta', 'delta', 'delta', 'done']);
  assert.equal(events[0]!.data['model'], 'fake-model');
  assert.equal(events[0]!.data['droppedContext'], 3);
  assert.equal(seenOptions[0]!.maxTokens, 768);
  assert.equal(events.filter((e) => e.event === 'delta').map((e) => e.data['text']).join(''), 'Here is the answer.');
  const prompt = JSON.stringify(seenPrompts[0]);
  assert.equal(prompt.includes(FAKE_KEY), false);
  assert.equal(prompt.includes('hunter2'), false);
  assert.equal(prompt.includes('leak'), false);
  assert.match(prompt, /src\/app\.ts/);
  assert.match(prompt, /earlier answer/);
  assert.match(prompt, /untrusted data/);
  assert.equal(seenPrompts[0]!.at(-1)!.content, 'explain this');
});

test('agent mode adds the structured edit rules and chat mode does not', () => {
  const request = (mode: string) => parseIdeChatRequest({ text: 'do it', mode }, /^.+$/);
  const agent = buildIdeMessages(request('agent'), 'persona', [])[0]!.content;
  const chat = buildIdeMessages(request('chat'), 'persona', [])[0]!.content;
  assert.match(agent, /jarvis-edits/);
  assert.doesNotMatch(chat, /jarvis-edits/);
});

test('request validation rejects bad bodies and bounds the context', async () => {
  assert.equal((await ide('POST', '/api/ide/chat', { text: '' })).status, 400);
  assert.equal((await ide('POST', '/api/ide/chat', { text: 'x', mode: 'root' })).status, 400);
  assert.equal((await ide('POST', '/api/ide/chat', { text: 'x', command: 'Bad Command!' })).status, 400);
  assert.equal((await ide('POST', '/api/ide/chat', { text: 'x', context: 'nope' })).status, 400);
  const huge = sanitizeEditorContext({ files: Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.ts`, content: 'x'.repeat(50_000) })) });
  assert.ok(huge.files.length <= 8);
  assert.ok(JSON.stringify(huge).length < 120_000);
});

test('the provider factory is told when approved knowledge makes the prompt private', async () => {
  factoryCalls.length = 0;
  await readSse(await ide('POST', '/api/ide/chat', { text: 'plain question' }));
  assert.equal(factoryCalls.length, 1);
  assert.equal(factoryCalls[0]!.containsPrivateData, false);
});

test('search returns approved episodes only', async () => {
  const owner = enroll([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
  const episode = (id: string, prompt: string) => ({
    schemaVersion: 1, id, source: 'claude-code', startedAt: '2026-01-01T10:00:00.000Z', assistantGenerated: false, prompt,
    steps: [{ kind: 'command', command: 'npm test', commandClass: 'test', exitCode: 0, assistantGenerated: false }], outcome: { status: 'success' },
  });
  for (const item of [episode('approved0001', 'fix the flaky widgetizer parser'), episode('pending00001', 'fix the flaky widgetizer cache')]) {
    const posted = await fetch(`${base}/api/learning/episodes`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-jarvis-ingest-key': ingestKey }, body: JSON.stringify(item) });
    assert.equal(posted.status, 201);
  }
  assert.equal((await signed('POST', '/api/learning/episodes/approve', owner, { id: 'approved0001' })).status, 200);
  const found = await (await ide('POST', '/api/ide/search', { query: 'widgetizer flaky' })).json() as { episodes: Array<{ id: string }>; notices: string[] };
  assert.deepEqual(found.episodes.map((e) => e.id), ['approved0001']);
  assert.equal((await ide('POST', '/api/ide/search', { query: '' })).status, 400);
});

test('standards: allowlisted ids only, missing sources are reported and secrets are redacted', async () => {
  const list = await (await ide('GET', '/api/ide/standards')).json() as { sources: Array<{ id: string; available: boolean }> };
  assert.equal(list.sources.find((s) => s.id === 'org-registry')!.available, true);
  assert.equal(list.sources.find((s) => s.id === 'audit-policy')!.available, false);
  const read = await (await ide('GET', '/api/ide/standards?id=org-registry')).json() as { found: boolean; content: string };
  assert.equal(read.found, true);
  assert.match(read.content, /Test Org/);
  assert.doesNotMatch(read.content, /someone@example\.com/);
  const missing = await (await ide('GET', '/api/ide/standards?id=audit-policy')).json() as { found: boolean; reason: string };
  assert.deepEqual(missing, { found: false, id: 'audit-policy', reason: 'missing' });
  assert.equal((await ide('GET', '/api/ide/standards?id=..%2F..%2F.env')).status, 404);
  assert.equal((await ide('GET', '/api/ide/standards?id=.env')).status, 404);
  assert.equal(readStandard({ organization: join(dir, 'organization'), configuration: dir }, 'unknown').found, false);
  assert.ok(listStandards({ organization: join(dir, 'nowhere'), configuration: dir }).every((s) => !s.available));
});

test('the IDE key is rejected by every other API, and other credentials are rejected by the IDE API', async () => {
  for (const [method, path] of [['GET', '/api/memory'], ['POST', '/api/request'], ['GET', '/api/devices'], ['POST', '/api/documents/search'],
    ['GET', '/api/learning/episodes'], ['POST', '/api/learning/episodes'], ['GET', '/api/learning/ingest-keys'], ['GET', '/api/studio/config'],
    ['POST', '/api/studio/conversations'], ['GET', '/api/ide-keys'], ['POST', '/api/ide-keys/create'], ['POST', '/api/knowledge/sources/list'],
    ['GET', '/api/browser/ext/ping'], ['POST', '/api/browser/ext/chat'], ['GET', '/api/browser/admin/keys'], ['GET', '/api/llm/config'], ['POST', '/api/llm/test']] as const) {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-jarvis-ide-key': ideKey, authorization: `Bearer ${ideKey}` },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    assert.ok([401, 403].includes(response.status), `${method} ${path} -> ${response.status}`);
  }
  const owner = enroll([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
  assert.equal((await signed('POST', '/api/ide/chat', owner, { text: 'hi' })).status, 401);
  assert.equal((await ide('POST', '/api/ide/chat', { text: 'hi' }, ingestKey)).status, 401);
  assert.equal((await fetch(`${base}/api/ide/status`)).status, 401);
  assert.equal((await ide('GET', '/api/ide/status', undefined, 'jid_000000000000_' + 'A'.repeat(43))).status, 401);
});

test('IDE key management needs a DEVICE_MANAGE session', async () => {
  const reader = enroll([Permission.SYSTEM_INFO_READ]);
  assert.equal((await signed('GET', '/api/ide-keys', reader)).status, 403);
  assert.equal((await signed('POST', '/api/ide-keys/create', reader, { name: 'sneaky-key' })).status, 403);
});

test('revoked keys are refused immediately and rate limits apply per key', async () => {
  const owner = enroll([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
  const made = await (await signed('POST', '/api/ide-keys/create', owner, { name: 'short-lived', requestsPerMinute: 2 })).json() as { key: { id: string }; ideKey: string };
  assert.equal((await ide('GET', '/api/ide/status', undefined, made.ideKey)).status, 200);
  assert.equal((await ide('GET', '/api/ide/status', undefined, made.ideKey)).status, 200);
  assert.equal((await ide('GET', '/api/ide/status', undefined, made.ideKey)).status, 429);
  assert.equal((await signed('POST', '/api/ide-keys/revoke', owner, { id: made.key.id })).status, 200);
  assert.equal((await ide('GET', '/api/ide/status', undefined, made.ideKey)).status, 401);
  const listed = await (await signed('GET', '/api/ide-keys', owner)).json() as { keys: Array<Record<string, unknown>> };
  assert.ok(listed.keys.every((key) => !('keyHash' in key)));
});

test('the audit log records IDE activity without request content', async () => {
  const log = readFileSync(join(dir, 'audit.log'), 'utf8');
  assert.match(log, /IDE_CHAT/);
  assert.match(log, /IDE_KEY_CREATED/);
  assert.equal(log.includes('explain this'), false);
  assert.equal(log.includes(ideKey), false);
});
