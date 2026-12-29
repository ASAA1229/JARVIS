/**
 * Owner-only HTTP routes: every guard (session, signature, permission, body, configuration) and the knowledge-base flow.
 * TEMPORARY / TEST DATA: devices, tokens and documents below are synthetic.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DeviceStatus, Permission, type DeviceRecord } from '../src/core/types.js';
import { handlePeerRoute, type PeerRouteContext } from '../src/peers/peerRoutes.js';
import { PeerError } from '../src/peers/peerRegistry.js';
import { ContentCipher, LocalSqliteStore, NoEmbeddings, RagControl, RagService } from '../src/rag/index.js';
import { RagRoutes } from '../src/server/ragRoutes.js';
import { ResearchRoutes } from '../src/server/researchRoutes.js';
import { handleSyncRoute, type SyncRouteContext } from '../src/sync/syncRoutes.js';
import { SyncError } from '../src/sync/syncService.js';

const TOKEN = 'test-owner-token-TEMPORARY-TEST-DATA-0123456789';
const device = (id: string, permissions: Permission[] = []): DeviceRecord => ({ id, name: id, publicKey: `pk-${id}`, status: DeviceStatus.ACTIVE, permissions, enrolledAt: 0, lastSeenAt: 0 }) as DeviceRecord;
const OWNER = device('owner', [Permission.DEVICE_MANAGE]);
const PHONE = device('phone', [Permission.SYSTEM_INFO_READ]);

interface Reply { status: number; data: any }
type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<unknown>;
interface Options { session?: string | null; body?: unknown }

/** The plumbing every route receives. Sessions: "owner" and "phone" are valid, anything else fails its signature. */
function plumbing() {
  const replies: Reply[] = [];
  const events: string[] = [];
  return {
    replies, events,
    audit: { record: (event: string) => { events.push(event); } },
    readJsonBody: async (req: IncomingMessage) => (req as unknown as { body: unknown }).body,
    authorize: (_req: IncomingMessage, session: string) => {
      const found = [OWNER, PHONE].find((d) => d.id === session);
      return found ? { valid: true, device: found } : { valid: false, error: 'bad signature' };
    },
    json: (_res: ServerResponse, status: number, data: unknown) => { replies.push({ status, data }); },
  };
}
function caller(handler: Handler, replies: Reply[]) {
  return async (method: string, path: string, { session = 'owner', body = {} }: Options = {}): Promise<Reply> => {
    const req = { method, headers: session === null ? {} : { 'x-session-id': session }, body } as unknown as IncomingMessage;
    const before = replies.length;
    await handler(req, { setHeader() {}, on() {} } as unknown as ServerResponse, new URL(path, 'http://127.0.0.1'));
    assert.equal(replies.length, before + 1, `${method} ${path} must answer exactly once`);
    return replies[before]!;
  };
}

function rag(service?: RagService, extra: Record<string, unknown> = {}) {
  const p = plumbing();
  const routes = new RagRoutes({ ...p, service, env: {}, ...extra } as never);
  return { ...p, routes, call: caller((q, s, u) => routes.handle(q, s, u), p.replies) };
}
const realService = () => new RagService({ store: new LocalSqliteStore({ path: ':memory:', cipher: new ContentCipher(TOKEN) }), control: new RagControl(undefined, undefined), embeddings: new NoEmbeddings() });

function research(extra: Record<string, unknown> = {}) {
  const p = plumbing();
  const asked: unknown[] = [];
  const config = { providers: {}, weights: {}, fetchAllowlist: [], freshnessWindowDays: { stable: 365, volatile: 7, normal: 90 }, sensitivityKeywords: {} };
  const session = { id: '00000000-0000-4000-8000-000000000001', sources: [{ id: 's1', tier: 1 }], status: 'answered', providersUsed: [] };
  const sessions = new Map([[session.id, session]]);
  const routes = new ResearchRoutes({
    ...p, jarvis: { audit: p.audit, deviceSecurity: { getTotpStatus: () => 'ENABLED', verifyStepUp: (_d: unknown, code: string) => code === '123456' } },
    engine: { providerStatus: () => [], research: async (r: unknown) => { asked.push(r); return session; } },
    store: { list: () => [...sessions.values()], get: (id: string) => sessions.get(id), delete: (id: string) => sessions.delete(id), save() {}, setValidation(s: { validation?: string }, status: string) { s.validation = status; } },
    getConfig: () => config, ...extra,
  } as never);
  return { ...p, asked, session, call: caller((q, s, u) => routes.handle(q, s, u), p.replies) };
}

test('owner-only APIs refuse missing sessions, bad signatures, non-object bodies and ordinary devices', async () => {
  const service = realService();
  for (const [name, call, path] of [['rag', rag(service).call, '/api/rag/search'], ['research', research().call, '/api/research/ask']] as const) {
    assert.equal((await call('POST', path, { session: null })).status, 401, name);
    assert.equal((await call('POST', path, { session: 'forged' })).status, 401, name);
    assert.equal((await call('POST', path, { session: 'phone', body: { query: 'x' } })).status, 403, name);
    for (const body of [null, [], 'text', 7]) assert.equal((await call('POST', path, { body })).status, 400, name);
  }
  await service.store.close();
});

test('knowledge base: a document is searchable only after the owner approves its collection', async () => {
  const service = realService();
  const { call, events, routes } = rag(service);
  assert.equal((await call('POST', '/api/rag/collections', { body: { name: 'handbook' } })).data.collection.approval, 'pending');
  const doc = await call('POST', '/api/rag/ingest', { body: { sourceName: 'leave.md', collection: 'handbook', content: 'Employees receive twenty five days of vacation every year.' } });
  assert.equal(doc.status, 201);
  const search = () => call('POST', '/api/rag/search', { body: { query: 'vacation days', analyze: true } });
  assert.equal((await search()).data.results.length, 0);
  assert.equal((await call('POST', '/api/rag/collections/approve', { body: { name: 'handbook' } })).status, 200);
  const found = await search();
  assert.equal(found.data.results[0].citation.source, 'leave.md');
  assert.ok(found.data.analysis);
  assert.equal((await call('POST', '/api/rag/collections/revoke', { body: { name: 'handbook' } })).status, 200);
  assert.equal((await search()).data.results.length, 0);
  assert.equal((await call('GET', '/api/rag/documents?collection=handbook')).data.documents.length, 1);
  assert.equal((await call('POST', '/api/rag/documents/delete', { body: { documentId: doc.data.documentId } })).status, 200);
  assert.equal((await call('POST', '/api/rag/documents/delete', { body: { documentId: doc.data.documentId } })).status, 404);
  assert.ok(events.includes('RAG_COLLECTION_APPROVED') && events.includes('RAG_DOCUMENT_DELETED'));
  await routes.close();
});

test('knowledge base: destructive calls need confirmation and invalid input is a 400', async () => {
  const service = realService();
  const { call, routes } = rag(service);
  await call('POST', '/api/rag/collections', { body: { name: 'handbook' } });
  assert.equal((await call('POST', '/api/rag/collections/delete', { body: { name: 'handbook' } })).status, 400);
  assert.equal((await call('GET', '/api/rag/collections')).data.collections.length, 1);
  assert.equal((await call('POST', '/api/rag/collections/delete', { body: { name: 'handbook', confirm: true } })).status, 200);
  for (const [path, body] of [['ingest', { collection: 'c', sourceName: 's' }], ['ingest', { documentBase64: 'not base64!' }], ['search', { query: 5 }], ['reindex', {}], ['conversations/opt-in', { conversationId: 'c' }], ['collections', { name: '../x' }]] as const) {
    assert.equal((await call('POST', `/api/rag/${path}`, { body })).status, 400, path);
  }
  for (const path of ['collections/revoke', 'connectors/delete']) assert.equal((await call('POST', `/api/rag/${path}`, { body: { name: 'none', id: 'none' } })).status, 404, path);
  assert.equal((await call('GET', '/api/rag/nothing')).status, 404);
  await routes.close();
});

test('knowledge base: unavailable parts answer 503 instead of failing', async () => {
  assert.equal((await rag(undefined).call('GET', '/api/rag/status')).status, 503);
  const service = realService();
  const { call, routes } = rag(service);
  assert.equal((await call('GET', '/api/rag/status')).data.legacyAvailable, false);
  assert.equal((await call('GET', '/api/rag/index')).status, 503);
  for (const path of ['conversations/sync', 'episodes/sync', 'index/run', 'migrate']) assert.equal((await call('POST', `/api/rag/${path}`)).status, 503, path);
  await routes.close();
});

test('research: settings and source validation need a fresh authenticator code', async () => {
  const saved: unknown[] = [];
  const { call, session, events } = research({ setConfig: (c: unknown) => saved.push(c) });
  assert.equal((await call('PUT', '/api/research/config', { body: { config: {} } })).status, 401);
  assert.equal((await call('PUT', '/api/research/config', { body: { config: {}, totpCode: '000000' } })).status, 401);
  assert.equal(saved.length, 0);
  assert.equal((await research().call('PUT', '/api/research/config', { body: { totpCode: '123456' } })).status, 503);
  const verify = { sessionId: session.id, sourceId: 's1', status: 'verified' };
  assert.equal((await call('POST', '/api/research/verify', { body: verify })).status, 401);
  assert.equal((await call('POST', '/api/research/verify', { body: { ...verify, status: 'true' } })).status, 400);
  assert.equal((await call('POST', '/api/research/verify', { body: { ...verify, sourceId: 'zz' } })).status, 404);
  assert.equal((await call('POST', '/api/research/verify', { body: { ...verify, totpCode: '123456' } })).status, 200);
  assert.deepEqual(events, ['RESEARCH_SOURCE_VALIDATED']);
});

test('research: input limits, session lookup and the per-device rate limit', async () => {
  const { call, asked, session } = research();
  const ask = (body: Record<string, unknown>) => call('POST', '/api/research/ask', { body: { query: 'why', ...body } });
  for (const bad of [{ query: 5 }, { urls: 'x' }, { urls: Array(6).fill('https://a.example') }, { urls: ['x'.repeat(2001)] }, { external: 'yes' }]) assert.equal((await ask(bad)).status, 400);
  assert.equal(asked.length, 0, 'invalid input never reaches the engine');
  for (let i = 0; i < 10; i++) assert.equal((await ask({ external: false })).status, 200);
  const limited = await ask({});
  assert.equal(limited.status, 429);
  assert.ok(limited.data.retryAfterSeconds > 0);
  for (const query of ['ab', 'x'.repeat(1001)]) assert.equal((await call('POST', '/api/research/plan', { body: { query } })).status, 400);
  const one = `/api/research/sessions/${session.id}`;
  assert.equal((await call('GET', one)).status, 200);
  assert.equal((await call('POST', `${one}/save`)).status, 503);
  assert.equal((await call('PATCH', one)).status, 405);
  assert.equal((await call('DELETE', one)).status, 200);
  assert.equal((await call('GET', one)).status, 404);
});

function peers(extra: Partial<Record<'registry' | 'discovery', unknown>> = {}) {
  const p = plumbing();
  const known = new Set(['phone']);
  const registry = {
    hubPublicKey: 'hub', isPeer: (id: string) => known.has(id), pendingPairing: () => null,
    list: () => [...known].map((deviceId) => ({ deviceId, name: deviceId, pairedAt: 1 })),
    startPairing: () => ({ code: '123456', expiresAt: 9 }), revoke: (id: string) => known.delete(id),
    confirmPairing: (d: DeviceRecord, code: unknown) => { if (code !== '123456') throw new PeerError(403, 'Wrong code'); return { deviceId: d.id, pairedBy: 'owner' }; },
  };
  const discovery = { status: () => ({ state: 'running' }), presenceOf: () => ({ online: true, lastSeenAt: 5, pendingSyncNotices: 2 }), forget() {} };
  const ctx = { ...p, registry, discovery, ...extra } as unknown as PeerRouteContext;
  return { ...p, call: caller((q, s, u) => handlePeerRoute(q, s, u, ctx), p.replies) };
}

test('peers: ordinary devices see only their own state and cannot start or revoke pairing', async () => {
  const { call } = peers();
  assert.equal((await call('GET', '/api/peers', { session: null })).status, 401);
  assert.equal((await call('GET', '/api/peers', { session: 'forged' })).status, 401);
  assert.deepEqual((await call('GET', '/api/peers', { session: 'phone' })).data, { discovery: { state: 'running' }, hubPublicKey: 'hub', paired: true });
  for (const path of ['pair/start', 'revoke']) assert.equal((await call('POST', `/api/peers/${path}`, { session: 'phone', body: { deviceId: 'owner' } })).status, 403);
  assert.equal((await peers({ registry: undefined }).call('GET', '/api/peers')).status, 503);
});

test('peers: pairing and revocation are validated and audited without the code', async () => {
  const { call, events } = peers();
  assert.equal((await call('GET', '/api/peers')).data.peers[0].state, 'online');
  assert.equal((await call('POST', '/api/peers/pair/start')).status, 400);
  assert.equal((await call('POST', '/api/peers/pair/start', { body: { deviceId: 'phone' } })).data.code, '123456');
  assert.equal((await call('POST', '/api/peers/pair/confirm', { session: 'phone', body: { code: '000000' } })).status, 403);
  assert.equal((await call('POST', '/api/peers/pair/confirm', { session: 'phone', body: { code: '123456' } })).data.paired, true);
  assert.equal((await call('POST', '/api/peers/revoke', { body: { deviceId: 'phone' } })).status, 200);
  assert.equal((await call('POST', '/api/peers/revoke', { body: { deviceId: 'phone' } })).status, 404);
  assert.deepEqual(events, ['LAN_PEER_PAIRING_STARTED', 'LAN_PEER_PAIRING_FAILED', 'LAN_PEER_PAIRED', 'LAN_PEER_REVOKED', 'LAN_PEER_REVOKED']);
});

function sync(service: Record<string, unknown> = {}, configured = true) {
  const p = plumbing();
  const revoked = { ...device('old'), status: DeviceStatus.REVOKED };
  const overview = { devices: ['owner', 'old'].map((deviceId) => ({ deviceId, capabilities: ['p2p-envelope'] })) };
  const ctx = { ...p, store: configured ? {} : undefined, sync: configured ? { overview: () => overview, ...service } : undefined, listDevices: () => [OWNER, PHONE, revoked] } as unknown as SyncRouteContext;
  return { ...p, call: caller((q, s, u) => handleSyncRoute(q, s, u, ctx), p.replies) };
}

test('sync: peers are listed only to negotiated devices and never include revoked ones', async () => {
  const { call } = sync();
  assert.equal((await call('GET', '/api/sync/peers', { session: null })).status, 401);
  assert.equal((await call('GET', '/api/sync/peers', { session: 'forged' })).status, 401);
  assert.equal((await call('GET', '/api/sync/peers', { session: 'phone' })).status, 403);
  assert.deepEqual((await call('GET', '/api/sync/peers')).data.peers.map((x: { deviceId: string }) => x.deviceId), ['owner']);
  assert.equal((await call('GET', '/api/sync/overview', { session: 'phone' })).status, 403);
  assert.equal((await call('GET', '/api/sync/overview')).status, 200);
  assert.equal((await sync({}, false).call('GET', '/api/sync/overview')).status, 503);
});

test('sync: service errors keep their status and internal failures stay hidden', async () => {
  const { call } = sync({ push: async () => { throw new SyncError(409, 'Conflict'); }, pull: () => { throw new Error('C:\\secret\\path exploded'); } });
  assert.deepEqual(await call('POST', '/api/sync/push'), { status: 409, data: { error: 'Conflict' } });
  assert.deepEqual(await call('GET', '/api/sync/pull'), { status: 500, data: { error: 'Sync request failed' } });
  assert.equal((await call('POST', '/api/sync/push', { body: [] })).status, 400);
  assert.equal((await call('GET', '/api/sync/unknown')).status, 404);
});
