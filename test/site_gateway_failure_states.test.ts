// JRV-I05 (JARVIS side): site AI gateway failure states not covered by site_ai_gateway.test.ts.
// Uses a MOCK upstream model; this is not live evidence against a real website.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLogger } from '../src/audit/audit.js';
import { SiteAiGateway, type ModelEndpoint } from '../src/gateway/siteAiGateway.js';
import { SiteClientStore } from '../src/gateway/siteClientStore.js';

const endpoint: ModelEndpoint = { baseUrl: 'http://model.test/v1', model: 'local-test-model' };

describe('site AI gateway: auth and failure states (mock upstream)', () => {
  let dir: string; let store: SiteClientStore; let gateway: SiteAiGateway; let base: string; let key: string;
  let upstream: () => Response | Promise<Response>; let upstreamCalls: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-gw-fail-'));
    store = new SiteClientStore(join(dir, 'site-clients.json'));
    key = store.create('example-site', { requestsPerMinute: 100, maxOutputTokens: 300 }).apiKey;
    upstreamCalls = 0;
    upstream = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    const fakeFetch = (async () => { upstreamCalls++; return upstream(); }) as typeof fetch;
    gateway = new SiteAiGateway({ store, audit: new AuditLogger(join(dir, 'audit.log')), modelEndpoint: () => endpoint, fetchImpl: fakeFetch, keepAliveMs: 20, firstTokenTimeoutMs: 400, idleTimeoutMs: 150 });
    base = `http://127.0.0.1:${await gateway.start(0)}`;
  });
  afterEach(async () => { await gateway.stop(); rmSync(dir, { recursive: true, force: true }); });

  const call = (body: string, token: string | null = key, method = 'POST', path = '/v1/chat/completions') =>
    fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(method === 'POST' ? { body } : {}) });
  const hello = JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] });

  test('a key revoked while in use is refused on the next request and the model is not called', async () => {
    assert.equal((await call(hello)).status, 200);
    const before = upstreamCalls;
    store.revoke('example-site');
    assert.equal((await call(hello)).status, 401);
    assert.equal(upstreamCalls, before);
  });

  test('malformed, empty and oversized bodies get 4xx errors and never reach the model', async () => {
    for (const bad of ['{not json', '', '[]', '{}', JSON.stringify({ messages: 'nope' })]) {
      const status = (await call(bad)).status;
      assert.ok(status >= 400 && status < 500, `body ${JSON.stringify(bad).slice(0, 20)} gave ${status}`);
    }
    assert.equal((await call(JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(70_000) }] }))).status, 413);
    assert.equal(upstreamCalls, 0);
  });

  test('wrong auth schemes, wrong methods and unknown paths are refused with the right status', async () => {
    const basic = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Basic ${key}`, 'Content-Type': 'application/json' }, body: hello });
    assert.equal(basic.status, 401);
    assert.equal((await call(hello, `${key}x`)).status, 401);
    const get = await call('', key, 'GET');
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    assert.equal((await call('', key, 'GET', '/v1/nope')).status, 404);
    assert.equal(upstreamCalls, 0);
  });

  test('upstream 5xx and rate-limit responses surface as gateway errors without leaking upstream text, and the gateway recovers', async () => {
    upstream = () => new Response('internal secret stack trace', { status: 500 });
    const failed = await call(hello);
    assert.ok(failed.status >= 500);
    assert.ok(!(await failed.text()).includes('secret stack trace'));
    upstream = () => new Response('slow down', { status: 429 });
    assert.ok((await call(hello)).status >= 429);
    upstream = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'back' }, finish_reason: 'stop' }] });
    assert.equal((await call(hello)).status, 200);
  });

  test('a client that disconnects mid-request does not break the gateway', async () => {
    upstream = () => new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ choices: [{ message: { role: 'assistant', content: 'late' }, finish_reason: 'stop' }] })), 150));
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: hello, signal: controller.signal }).catch(() => undefined);
    setTimeout(() => controller.abort(), 30);
    await pending;
    await new Promise((r) => setTimeout(r, 250));
    upstream = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    assert.equal((await call(hello)).status, 200);
  });
});
