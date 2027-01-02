import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLogger } from '../src/audit/audit.js';
import { SiteAiGateway, type ModelEndpoint } from '../src/gateway/siteAiGateway.js';
import { SiteClientStore } from '../src/gateway/siteClientStore.js';

/**
 * Contract with a website client: loopback POST /v1/chat/completions,
 * bearer site key (jrv_<12 hex>_<43>), X-Jarvis-Profile header + jarvis_profile body, streaming SSE deltas.
 */
const endpoint: ModelEndpoint = { baseUrl: 'http://model.test/v1', model: 'local-test-model' };
const SITE_KEY = /^jrv_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/;

describe('JARVIS gateway contract with a website client', () => {
  let dir: string;
  let gateway: SiteAiGateway;
  let base: string;
  let key: string;
  let upstreamCalls = 0;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'jarvis-site-contract-'));
    const store = new SiteClientStore(join(dir, 'site-clients.json'));
    key = store.create('example-site', { requestsPerMinute: 30 }, ['main-profile']).apiKey;
    upstreamCalls = 0;
    const fakeFetch = (async () => {
      upstreamCalls++;
      const body = ['Hello ', 'from JARVIS'].map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;
    gateway = new SiteAiGateway({ store, audit: new AuditLogger(join(dir, 'audit.log')), modelEndpoint: () => endpoint, fetchImpl: fakeFetch, keepAliveMs: 20 });
    base = `http://127.0.0.1:${await gateway.start(0)}`;
  });

  afterEach(async () => {
    await gateway.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  // Same body/headers a website client sends.
  const siteCall = (profile: string, headerProfile: string | null = profile, requestId = 'req-12345678') => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      ...(headerProfile ? { 'X-Jarvis-Profile': headerProfile } : {}),
      'X-Request-ID': requestId,
    },
    body: JSON.stringify({
      model: 'jarvis', stream: true, jarvis_profile: profile,
      messages: [{ role: 'system', content: 'Answer only from the profile.' }, { role: 'user', content: 'What do you do?' }],
    }),
  });

  test('issued site keys match the documented key format', () => {
    assert.match(key, SITE_KEY);
  });

  test('streams choices[0].delta.content chunks ending with [DONE] and echoes the request id', async () => {
    const response = await siteCall('main-profile');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(response.headers.get('x-request-id'), 'req-12345678');
    const events = (await response.text()).split('\n\n').filter((e) => e.startsWith('data: '));
    assert.equal(events.at(-1), 'data: [DONE]');
    const text = events.slice(0, -1).map((e) => (JSON.parse(e.slice(6)) as { choices: Array<{ delta: { content?: string } }> }).choices[0]?.delta.content ?? '').join('');
    assert.equal(text, 'Hello from JARVIS');
  });

  test('a key scoped to one profile rejects other or missing profiles before any model call', async () => {
    assert.equal((await siteCall('someone-else')).status, 403);
    assert.equal((await siteCall('main-profile', 'someone-else')).status, 400);
    const noProfile = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(noProfile.status, 403);
    assert.equal(upstreamCalls, 0);
  });

  test('chat cannot request tools, so it cannot trigger automation', async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-Jarvis-Profile': 'main-profile' },
      body: JSON.stringify({ jarvis_profile: 'main-profile', tools: [{ type: 'function' }], messages: [{ role: 'user', content: 'Hi' }] }),
    });
    assert.equal(response.status, 400);
    assert.equal(upstreamCalls, 0);
  });
});
