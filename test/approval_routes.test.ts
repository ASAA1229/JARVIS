import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './helpers/freePort.js';
import { JarvisServer } from '../src/server/server.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission, TaskState } from '../src/core/types.js';

const OWNER_TOKEN = 'approval-routes-test-token-0123456789abcdef';
const previousToken = process.env.JARVIS_OWNER_CONTROL_TOKEN;
const previousDb = process.env.JARVIS_DB_PATH;
const dir = mkdtempSync(join(tmpdir(), 'jarvis-approval-routes-'));
process.env.JARVIS_OWNER_CONTROL_TOKEN = OWNER_TOKEN;
delete process.env.JARVIS_DB_PATH;
after(() => {
  if (previousToken === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN;
  else process.env.JARVIS_OWNER_CONTROL_TOKEN = previousToken;
  if (previousDb !== undefined) process.env.JARVIS_DB_PATH = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

type Who = { sessionId: string; privateKey: string };

function headers(who: Who, method: string, path: string, body?: unknown): Record<string, string> {
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  const canonical = CryptoUtil.buildCanonicalRequestString(method, path, who.sessionId, timestamp, nonce, body);
  return {
    'content-type': 'application/json', 'x-session-id': who.sessionId, 'x-request-timestamp': String(timestamp),
    'x-request-nonce': nonce, 'x-request-signature': CryptoUtil.signData(canonical, who.privateKey),
  };
}

test('approval and memory-layer routes: owner-only, lazy database, task batch refused without an authenticator', async () => {
  const statePath = join(dir, 'devices.json');
  const port = await freePort();
  const server = new JarvisServer(port, join(dir, 'audit.log'), statePath);
  await server.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    // No session: refused, and the database is not created by an unauthenticated request.
    const anonymous = await fetch(`${base}/api/approvals/queues`);
    assert.equal(anonymous.status, 401);
    assert.equal(existsSync(statePath + '.sqlite'), false);

    const service = server.getService();
    const keys = CryptoUtil.generateEd25519KeyPair();
    const challenge = service.identity.createEnrollmentChallenge([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
    const enrolled = service.identity.enrollDevice(challenge.challengeToken, 'routes-owner', keys.publicKey);
    assert.equal(enrolled.success, true);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const created = service.identity.createSession(enrolled.deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, keys.privateKey), timestamp, nonce);
    assert.equal(created.success, true);
    const who: Who = { sessionId: created.sessionId!, privateKey: keys.privateKey };

    const queues = await fetch(`${base}/api/approvals/queues`, { headers: headers(who, 'GET', '/api/approvals/queues') });
    assert.equal(queues.status, 200);
    const ids = ((await queues.json()) as { queues: Array<{ id: string }> }).queues.map((queue) => queue.id);
    for (const id of ['memory-candidates', 'memory-layers', 'task-approvals']) assert.ok(ids.includes(id), id);
    assert.equal(existsSync(statePath + '.sqlite'), true);

    // A pending task; bulk approval without an enrolled authenticator is refused and nothing executes.
    const waiting = await service.submitOperations(who.sessionId, 'Save a note', [{ operation: 'memory:save', parameters: { category: 'preference', content: 'routes test note' } }]);
    assert.equal(waiting.state, TaskState.AWAITING_APPROVAL);
    // The policy marks memory:save HIGH, so the default batch excludes it.
    const items = await fetch(`${base}/api/approvals/items?queue=task-approvals`, { headers: headers(who, 'GET', '/api/approvals/items') });
    const listed = ((await items.json()) as { items: Array<{ id: string; risk: string }> }).items;
    assert.equal(listed.find((item) => item.id === waiting.approvalId)?.risk, 'high');
    const plain = { queueId: 'task-approvals', action: 'approve', expectedCount: 1, confirm: true };
    const excluded = await fetch(`${base}/api/approvals/bulk/execute`, { method: 'POST', headers: headers(who, 'POST', '/api/approvals/bulk/execute', plain), body: JSON.stringify(plain) });
    assert.equal(((await excluded.json()) as { code: string }).code, 'nothing_to_do');
    // Explicitly included with the second confirmation: still refused without an enrolled authenticator.
    const body = { ...plain, includeHighRisk: true, highRiskConfirmation: 'APPROVE 1 HIGH-RISK' };
    const refused = await fetch(`${base}/api/approvals/bulk/execute`, { method: 'POST', headers: headers(who, 'POST', '/api/approvals/bulk/execute', body), body: JSON.stringify(body) });
    const refusal = (await refused.json()) as { code: string };
    assert.equal(refused.status, 403, JSON.stringify(refusal));
    assert.equal(refusal.code, 'step_up_unavailable');
    assert.equal(service.listTasks().find((task) => task.approvalId === waiting.approvalId)?.state, TaskState.AWAITING_APPROVAL);

    // Durable memory layers only ever create pending items.
    const remember = { layer: 'preference', content: 'The owner prefers concise answers.' };
    const stored = await fetch(`${base}/api/memory-layers/remember`, { method: 'POST', headers: headers(who, 'POST', '/api/memory-layers/remember', remember), body: JSON.stringify(remember) });
    assert.equal(stored.status, 201);
    assert.equal(((await stored.json()) as { status: string }).status, 'pending');
  } finally {
    await server.stop();
  }
});
