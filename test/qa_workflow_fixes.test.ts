import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JarvisServer } from '../src/server/server.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission } from '../src/core/types.js';
import { validateToolParameters } from '../src/policy/toolRegistry.js';
import { isActionRequest } from '../src/conversation/conversationalAssistant.js';
import { planWorkflowRequest } from '../src/workflows/workflowPlanner.js';
import { freePort } from './helpers/freePort.js';

/** Regression tests for defects found by driving the HUD and the companion page in a browser (2026-12-29). */
process.env.JARVIS_OWNER_CONTROL_TOKEN = 'qa-workflow-fixes-owner-token-0123456789abc';
const read = (name: string) => readFileSync(new URL('../src/companion/' + name, import.meta.url), 'utf8');

test('composer steps are objects; every other "steps" parameter stays an array of strings', () => {
  const step = { id: 's1', operation: 'system:get_os_info', parameters: {}, dependsOn: [] };
  assert.equal(validateToolParameters('workflow:compose', { name: 'qa', steps: [step] }), undefined);
  for (const steps of ['s1', ['s1'], [null], [[step]]]) {
    assert.match(validateToolParameters('workflow:compose', { name: 'qa', steps }) ?? '', /array of objects/);
  }
  assert.match(validateToolParameters('workflow:create', { name: 'qa', steps: [step] }) ?? '', /array of strings/);
});

test('the disk space shortcut on both pages reads the disk instead of asking the language model', () => {
  for (const page of ['index.html', 'hud.html']) {
    const prompt = /data-(?:prompt|cmd)="([^"]*disk space[^"]*)"/i.exec(read(page))?.[1];
    assert.ok(prompt, page);
    assert.equal(isActionRequest(prompt), true, prompt);
  }
  assert.equal(isActionRequest('What is a disk?'), false);
});

test('the workflow panel schedules with the phrase the planner understands (it used to become an app launch)', () => {
  const source = read('hud-panels.js');
  const example = /placeholder: 'e\.g\. (every [^']+)'/.exec(source)?.[1];
  const prefix = /text: '([^']*workflow )' \+ workflow\.name \+ ' ' \+ when/.exec(source)?.[1];
  const operation = planWorkflowRequest(`${prefix}morning-brief ${example}`)?.operations[0];
  assert.equal(operation?.operation, 'schedule:create', `${prefix}morning-brief ${example}`);
  assert.equal(operation?.parameters['requestText'], 'run workflow morning-brief');
});

test('both pages wait longer for a reply than the 180 second local model limit', () => {
  for (const file of ['app.js', 'hud.js']) {
    const source = read(file);
    assert.ok(Number(/const REQUEST_TIMEOUT_MS = (\d+);/.exec(source)?.[1]) > 180_000, file);
    assert.match(source, /controller\.abort\(\), REQUEST_TIMEOUT_MS\)/);
  }
});

test('composed workflows save after approval, the audit view survives polling, and plan answers use real line breaks', async () => {
  // Fake loopback model: never the machine's own Ollama.
  const plan = {
    goal: 'Move the data', status: 'ready', clarification: null, confidence: 0.9,
    steps: ['Copy', 'Check'].map((title, index) => ({ id: 'p' + index, title, description: title + ' it', dependencies: [], approvalRequired: false, risk: 'low' })),
  };
  const model = createServer((request, response) => {
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(plan) }, done: true }));
  });
  const modelPort = await freePort();
  await new Promise<void>((resolve) => model.listen(modelPort, '127.0.0.1', resolve));
  const savedUrl = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = `http://127.0.0.1:${modelPort}`;
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-qa-fixes-'));
  const port = await freePort();
  const server = new JarvisServer(port, join(dir, 'audit.log'), join(dir, 'state.json'));
  await server.start();
  try {
    const { identity } = server.getService();
    const keys = CryptoUtil.generateEd25519KeyPair();
    const challenge = identity.createEnrollmentChallenge([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
    const { deviceId } = identity.enrollDevice(challenge.challengeToken, 'qa-owner', keys.publicKey);
    const at = Date.now();
    const sessionNonce = CryptoUtil.randomToken(16);
    const { sessionId } = identity.createSession(deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${at}:${sessionNonce}`, keys.privateKey), at, sessionNonce);
    const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const time = Date.now();
      const nonce = CryptoUtil.randomToken(16);
      const canonical = CryptoUtil.buildCanonicalRequestString(method, path, sessionId!, time, nonce, body);
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-session-id': sessionId!, 'x-request-timestamp': String(time), 'x-request-nonce': nonce, 'x-request-signature': CryptoUtil.signData(canonical, keys.privateKey) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, json: await response.json() as any };
    };

    const steps = [
      { id: 's1', operation: 'system:get_os_info', parameters: {}, dependsOn: [] },
      { id: 's2', operation: 'system:get_memory_info', parameters: {}, dependsOn: ['s1'] },
    ];
    const composed = await call('POST', '/api/workflows/compose', { name: 'qa-flow', description: 'qa', steps });
    assert.equal(composed.json.state, 'AWAITING_APPROVAL', JSON.stringify(composed.json));
    const approved = await call('POST', '/api/approval/approve', { approvalId: composed.json.approvalId });
    assert.equal(approved.json.state, 'COMPLETED', JSON.stringify(approved.json));
    const saved = (await call('GET', '/api/workflows')).json.workflows.find((workflow: { name: string }) => workflow.name === 'qa-flow');
    assert.equal(saved?.steps, 2);

    for (let poll = 0; poll < 55; poll++) await call('GET', '/api/notifications');
    const audit = (await call('GET', '/api/audit')).json;
    const types = (records: Array<{ eventType: string }>) => records.map((record) => record.eventType);
    assert.equal(types(audit.records).includes('APPROVAL_GRANTED'), false, 'the raw tail is all polling by now');
    assert.ok(types(audit.activity).includes('APPROVAL_GRANTED'));
    assert.equal(types(audit.activity).includes('SIGNED_REQUEST_AUTHENTICATED'), false);

    const answer = (await call('POST', '/api/request', { text: 'plan the migration steps' })).json;
    assert.equal(answer.data?.kind, 'agent', JSON.stringify(answer));
    assert.equal(answer.message, 'Move the data\n1. Copy: Copy it\n2. Check: Check it');
  } finally {
    await server.stop();
    await new Promise((resolve) => model.close(resolve));
    if (savedUrl === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = savedUrl;
    rmSync(dir, { recursive: true, force: true });
  }
});
