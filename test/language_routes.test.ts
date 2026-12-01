import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JarvisCoreService } from '../src/core/service.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission } from '../src/core/types.js';
import { handleLanguageRoute, isLanguageRoute } from '../src/server/languageRoutes.js';
import { LanguageService } from '../src/language/service.js';

const OWNER_TOKEN = 'owner-control-token-for-language-route-tests';

function enroll(service: JarvisCoreService, permissions: Permission[], name: string, nonceChar: string): string {
  const keys = CryptoUtil.generateEd25519KeyPair();
  const challenge = service.identity.createEnrollmentChallenge(permissions);
  const enrolled = service.identity.enrollDevice(challenge.challengeToken, name, keys.publicKey);
  assert.equal(enrolled.success, true);
  const timestamp = Date.now();
  const nonce = nonceChar.repeat(32);
  const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, keys.privateKey);
  const session = service.identity.createSession(enrolled.deviceId!, signature, timestamp, nonce);
  assert.equal(session.success, true);
  return session.sessionId!;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function harness(replies: string[] = ['{"name":"John","age":"25","role":"admin"}']) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lang-routes-'));
  const jarvis = new JarvisCoreService(new LocalHeuristicPlanner(), join(dir, 'audit.log'), join(dir, 'state'), OWNER_TOKEN);
  const ownerSession = enroll(jarvis, [Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE], 'lang owner', 'a');
  const viewerSession = enroll(jarvis, [Permission.SYSTEM_INFO_READ], 'lang viewer', 'b');
  let call = 0;
  const service = new LanguageService({ model: { complete: async () => replies[Math.min(call++, replies.length - 1)]! } });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handleLanguageRoute(req, res, url, {
      jarvis, service,
      readJsonBody: (request) => new Promise((resolve, reject) => {
        let body = '';
        request.on('data', (chunk: Buffer) => { body += chunk.toString(); if (body.length > 300000) reject(new Error('Payload too large')); });
        request.on('end', () => resolve(body ? JSON.parse(body) : {}));
      }),
      authorize: (_req, sessionId) => {
        const auth = jarvis.identity.validateDeviceSession(sessionId);
        return auth.valid && auth.device ? { valid: true, device: auth.device } : { valid: false, error: auth.error };
      },
      json: (response, status, data) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)); },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const request = async (method: string, path: string, body?: unknown, session: string | null = ownerSession): Promise<{ status: number; json: Json }> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(session ? { 'x-session-id': session } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, json: (await response.json()) as Json };
  };
  return { jarvis, request, viewerSession, close: () => { server.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('language routes require an owner (DEVICE_MANAGE) session', async () => {
  const h = await harness();
  try {
    assert.equal(isLanguageRoute('/api/language/correct'), true);
    assert.equal((await h.request('POST', '/api/language/correct', { text: 'creat' }, null)).status, 401);
    assert.equal((await h.request('POST', '/api/language/correct', { text: 'creat' }, h.viewerSession)).status, 403);
    assert.equal((await h.request('GET', '/api/language/terms', undefined, h.viewerSession)).status, 403);
    assert.equal((await h.request('POST', '/api/language/correct', { text: 5 })).status, 400);
  } finally { h.close(); }
});

test('correct route returns changes and learns from feedback; audit carries lengths only', async () => {
  const h = await harness();
  try {
    const text = 'creat a new usr acount';
    const response = await h.request('POST', '/api/language/correct', { text });
    assert.equal(response.status, 200);
    assert.equal(response.json['corrected'], 'Create a new user account');
    assert.equal(response.json['changes'].length, 3);

    assert.equal((await h.request('POST', '/api/language/correct/feedback', { from: 'usr', to: 'user', accepted: false })).status, 200);
    assert.equal((await h.request('POST', '/api/language/correct', { text: 'the usr' })).json['corrected'], 'The usr');

    const records = JSON.stringify(h.jarvis.audit.getRecords().filter((r) => String(r.eventType).startsWith('LANGUAGE_')));
    assert.match(records, /LANGUAGE_CORRECT/);
    assert.match(records, new RegExp(`"textLength":${text.length}`));
    assert.ok(!records.includes('acount'), 'audit must not contain the text');
  } finally { h.close(); }
});

test('terms: add, learn pending, approve gate, approve-all, undo, edit, delete', async () => {
  const h = await harness();
  try {
    const added = await h.request('POST', '/api/language/terms', { term: 'EMS', expansion: 'Employee Management System', synonyms: ['hr portal'], scope: 'project', project: 'hr' });
    assert.equal(added.status, 201);
    assert.equal(added.json['term'].status, 'approved');
    assert.equal((await h.request('POST', '/api/language/terms', { term: 'EMS' })).status, 400);
    assert.equal((await h.request('POST', '/api/language/terms', { term: 'EMS', expansion: 'Employee Management System', scope: 'project', project: 'hr' })).status, 400);

    const learned = await h.request('POST', '/api/language/terms/learn', { text: 'PO = Purchase Order. Also QA (Quality Assurance).', sources: false });
    assert.equal(learned.json['added'], 2);
    const pending = await h.request('GET', '/api/language/terms?status=pending');
    assert.equal(pending.json['terms'].length, 2);
    assert.equal(pending.json['pending'], 2);

    // Pending terms do not interpret.
    assert.equal((await h.request('POST', '/api/language/terms/expand', { text: 'Send the PO now' })).json['annotations'].length, 0);

    const first = pending.json['terms'][0]['id'] as string;
    assert.equal((await h.request('POST', `/api/language/terms/${first}/approve`, {})).status, 200);
    const all = await h.request('POST', '/api/language/terms/approve-all', {});
    assert.equal(all.json['approved'], 1);
    assert.equal((await h.request('GET', '/api/language/terms?status=pending')).json['terms'].length, 0);
    const undone = await h.request('POST', '/api/language/terms/undo', { token: all.json['undoToken'] });
    assert.equal(undone.json['reverted'], 1);
    assert.equal((await h.request('GET', '/api/language/terms?status=pending')).json['terms'].length, 1);
    assert.equal((await h.request('POST', '/api/language/terms/undo', { token: 'nope' })).status, 400);

    // Project-aware expansion.
    const expand = await h.request('POST', '/api/language/terms/expand', { text: 'EMS is down', project: 'hr' });
    assert.equal(expand.json['expanded'], 'EMS (Employee Management System) is down');
    assert.equal((await h.request('POST', '/api/language/terms/expand', { text: 'EMS is down', project: 'other' })).json['annotations'].length, 0);

    const id = added.json['term']['id'] as string;
    const edited = await h.request('PATCH', `/api/language/terms/${id}`, { expansion: 'Employee Mgmt System' });
    assert.equal(edited.json['term'].expansion, 'Employee Mgmt System');
    assert.equal((await h.request('DELETE', `/api/language/terms/${id}`)).status, 200);
    assert.equal((await h.request('GET', `/api/language/terms/${id}`)).status, 404);
    const rejectId = (await h.request('GET', '/api/language/terms?status=pending')).json['terms'][0]['id'] as string;
    assert.equal((await h.request('POST', `/api/language/terms/${rejectId}/reject`, {})).status, 200);
  } finally { h.close(); }
});

test('json conversion routes', async () => {
  const h = await harness();
  try {
    const english = await h.request('POST', '/api/language/json-to-english', { json: '{"users":[{"name":"A"},{"name":"B"}]}' });
    assert.equal(english.json['valid'], true);
    assert.match(english.json['text'], /a list of 2 users, each with name/);
    assert.equal((await h.request('POST', '/api/language/json-to-english', { json: '{oops' })).json['valid'], false);
    assert.equal((await h.request('POST', '/api/language/json-to-english', { json: { a: 1 }, detail: 'nope' })).status, 400);

    const schema = { type: 'object', required: ['name', 'age'], properties: { name: { type: 'string' }, age: { type: 'integer' }, role: { type: 'string' } } };
    const result = await h.request('POST', '/api/language/english-to-json', { text: 'Create a user named John, age 25, role admin', schema });
    assert.deepEqual(result.json, { json: { name: 'John', age: 25, role: 'admin' }, valid: true, errors: [], attempts: 1 });
    assert.equal((await h.request('POST', '/api/language/english-to-json', { text: '' })).status, 400);

    const validation = await h.request('POST', '/api/language/validate', { json: { name: 'J' }, schema });
    assert.equal(validation.json['valid'], false);
    assert.match(validation.json['errors'][0], /age/);
    assert.equal((await h.request('POST', '/api/language/nope', {})).status, 404);
  } finally { h.close(); }
});
