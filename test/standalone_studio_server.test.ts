import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from './helpers/freePort.js';
import { StandaloneStudioServer } from '../src/studio/standaloneServer.js';

const envNames = [
  'JARVIS_STUDIO_HOST', 'JARVIS_STUDIO_PORT', 'JARVIS_STUDIO_API_HOST', 'JARVIS_STUDIO_API_PORT',
  'JARVIS_STUDIO_CORE_PORT',
  'JARVIS_STUDIO_ALLOWED_HOSTS', 'JARVIS_STUDIO_TLS_CERT', 'JARVIS_STUDIO_TLS_KEY',
  'JARVIS_STUDIO_AUTH_PATH', 'JARVIS_STUDIO_KEYS_PATH', 'JARVIS_STUDIO_AUDIT_PATH',
  'OLLAMA_URL', 'OLLAMA_MODEL',
];
const previousEnv = new Map(envNames.map((name) => [name, process.env[name]]));
let directory: string;
let service: StandaloneStudioServer;
let studioPort: number;
let apiPort: number;
let corePort: number;
let modelPort: number;
let modelServer: ReturnType<typeof createServer>;
let coreServer: ReturnType<typeof createServer>;
const proxiedRequests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'jarvis-studio-service-'));
  studioPort = await freePort();
  apiPort = await freePort();
  corePort = await freePort();
  modelPort = await freePort();
  process.env['JARVIS_STUDIO_HOST'] = '127.0.0.1';
  process.env['JARVIS_STUDIO_PORT'] = String(studioPort);
  process.env['JARVIS_STUDIO_API_HOST'] = '127.0.0.1';
  process.env['JARVIS_STUDIO_API_PORT'] = String(apiPort);
  process.env['JARVIS_STUDIO_CORE_PORT'] = String(corePort);
  process.env['JARVIS_STUDIO_ALLOWED_HOSTS'] = '127.0.0.1';
  delete process.env['JARVIS_STUDIO_TLS_CERT'];
  delete process.env['JARVIS_STUDIO_TLS_KEY'];
  process.env['JARVIS_STUDIO_AUTH_PATH'] = join(directory, 'owner.json');
  process.env['JARVIS_STUDIO_KEYS_PATH'] = join(directory, 'keys.json');
  process.env['JARVIS_STUDIO_AUDIT_PATH'] = join(directory, 'audit.log');
  process.env['OLLAMA_URL'] = `http://127.0.0.1:${modelPort}`;
  process.env['OLLAMA_MODEL'] = 'test-model';

  modelServer = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/chat') {
      res.end(JSON.stringify({ message: { content: 'Local Studio reply.' } }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Key API reply.' }, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => modelServer.listen(modelPort, '127.0.0.1', resolve));
  coreServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    proxiedRequests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    if (req.url === '/deviceCrypto.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end('window.JarvisDeviceCrypto = {};');
      return;
    }
    if (req.url === '/api/owner/login') {
      res.writeHead(201, { 'Content-Type': 'application/json', 'Set-Cookie': 'owner-session=test; Path=/; HttpOnly' });
      res.end(JSON.stringify({ challengeToken: 'test-challenge' }));
      return;
    }
    if (req.url?.startsWith('/api/studio/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: delta\ndata: {"text":"streamed"}\n\n');
      res.end('event: done\ndata: {}\n\n');
      return;
    }
    if (req.url?.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ forwarded: true, path: req.url }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => coreServer.listen(corePort, '127.0.0.1', resolve));
  service = new StandaloneStudioServer('test-setup-code');
  await service.start();
});

after(async () => {
  await service.stop();
  await new Promise<void>((resolve, reject) => coreServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => modelServer.close((error) => error ? reject(error) : resolve()));
  rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of previousEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('full owner Studio and its device crypto asset are served on the standalone origin', async () => {
  const origin = `http://127.0.0.1:${studioPort}`;
  const page = await fetch(`${origin}/studio/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<section id="code-view"/);
  assert.equal((await fetch(`${origin}/studio/studio.js`)).status, 200);
  assert.equal((await fetch(`${origin}/studio/code/code.js`)).status, 200);
  assert.equal((await fetch(`${origin}/studio/..%2fpackage.json`)).status, 404);
  const crypto = await fetch(`${origin}/deviceCrypto.js`);
  assert.equal(crypto.status, 200);
  assert.match(await crypto.text(), /JarvisDeviceCrypto/);
});

test('full Studio proxies signed requests and streams without changing the owner API paths', async () => {
  const origin = `http://127.0.0.1:${studioPort}`;
  proxiedRequests.length = 0;
  const read = await fetch(`${origin}/api/studio/conversations?q=garden`, {
    headers: {
      Origin: origin,
      'x-session-id': 'signed-session',
      'x-request-signature': 'signed-request',
      Cookie: 'existing-owner-cookie=value',
    },
  });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { forwarded: true, path: '/api/studio/conversations?q=garden' });
  assert.equal(proxiedRequests[0]?.url, '/api/studio/conversations?q=garden');
  assert.equal(proxiedRequests[0]?.headers['x-session-id'], 'signed-session');
  assert.equal(proxiedRequests[0]?.headers['x-request-signature'], 'signed-request');
  assert.equal(proxiedRequests[0]?.headers.cookie, 'existing-owner-cookie=value');

  const login = await fetch(`${origin}/api/owner/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerToken: 'owner-token' }),
  });
  assert.equal(login.status, 201);
  assert.equal(login.headers.get('set-cookie'), 'owner-session=test; Path=/; HttpOnly');
  assert.deepEqual(await login.json(), { challengeToken: 'test-challenge' });
  assert.equal(proxiedRequests[1]?.body, '{"ownerToken":"owner-token"}');

  const stream = await fetch(`${origin}/api/studio/stream`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(await stream.text(), /event: delta[\s\S]*event: done/);

  const crossOrigin = await fetch(`${origin}/api/owner/login`, {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ownerToken: 'owner-token' }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(proxiedRequests.length, 3);
});

test('standalone text Studio keeps its separate login and text API keys under /standalone/', async () => {
  const origin = `http://127.0.0.1:${studioPort}`;
  const base = `${origin}/api/standalone-studio`;
  const page = await fetch(`${origin}/standalone/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Set up the owner account/);
  assert.deepEqual(await (await fetch(`${base}/auth/session`)).json(), { authenticated: false });
  assert.equal((await fetch(`${base}/config`)).status, 401);

  const setup = await fetch(`${base}/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'test-setup-code', password: 'a-unique-studio-password' }),
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  assert.deepEqual(await (await fetch(`${base}/auth/session`, { headers: { Cookie: cookie } })).json(), { authenticated: true });
  assert.equal((await fetch(`${base}/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupCode: 'test-setup-code', password: 'a-different-studio-password' }),
  })).status, 409);

  const config = await fetch(`${base}/config`, { headers: { Cookie: cookie } });
  assert.equal(config.status, 200);
  assert.equal((await config.json() as { apiBaseUrl: string }).apiBaseUrl, `http://127.0.0.1:${apiPort}/v1`);

  const chat = await fetch(`${base}/chat`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello Studio' }] }),
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json() as { reply: string }).reply, 'Local Studio reply.');

  const created = await fetch(`${base}/keys`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'phone-test' }),
  });
  assert.equal(created.status, 201);
  const createdData = await created.json() as { apiKey: string; client: { id: string }; apiBaseUrl: string };
  assert.match(createdData.apiKey, /^jrv_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.equal(createdData.apiBaseUrl, `http://127.0.0.1:${apiPort}/v1`);

  const keyCall = await fetch(`${createdData.apiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${createdData.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'jarvis', messages: [{ role: 'user', content: 'test' }] }),
  });
  assert.equal(keyCall.status, 200);
  assert.equal((await keyCall.json() as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, 'Key API reply.');

  const crossOrigin = await fetch(`${base}/keys`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'other-key' }),
  });
  assert.equal(crossOrigin.status, 403);

  const listed = await fetch(`${base}/keys`, { headers: { Cookie: cookie } });
  const clients = (await listed.json() as { clients: Array<Record<string, unknown>> }).clients;
  assert.equal(clients.length, 1);
  assert.equal('apiKey' in clients[0]!, false);

  const revoked = await fetch(`${base}/keys/${createdData.client.id}`, {
    method: 'DELETE', headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(revoked.status, 200);
  const rejected = await fetch(`${createdData.apiBaseUrl}/models`, { headers: { Authorization: `Bearer ${createdData.apiKey}` } });
  assert.equal(rejected.status, 401);

  await fetch(`${base}/auth/logout`, { method: 'POST', headers: { Cookie: cookie, Origin: origin } });
  assert.equal((await fetch(`${base}/config`, { headers: { Cookie: cookie } })).status, 401);
  assert.deepEqual(await (await fetch(`${base}/auth/session`, { headers: { Cookie: cookie } })).json(), { authenticated: false });
  const failedLogin = await fetch(`${base}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong-password' }),
  });
  assert.equal(failedLogin.status, 401);
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-unique-studio-password' }),
  });
  assert.equal(login.status, 200);

  const priorHost = process.env['JARVIS_STUDIO_HOST'];
  process.env['JARVIS_STUDIO_HOST'] = '0.0.0.0';
  assert.throws(() => new StandaloneStudioServer(), /require TLS/);
  process.env['JARVIS_STUDIO_HOST'] = priorHost;
});
