import test from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_ROUTES, PROTECTED_ROUTES, verifyDeployment } from '../scripts/verify-deploy.mjs';

type Result = { name: string; ok: boolean; detail: string };
const URL_UNDER_TEST = 'https://jarvis.203-0-113-5.sslip.io';

/** A stand-in for the public address: Caddy (redirect, HSTS) in front of the edge listener. */
function fakeDeployment(overrides: Record<string, number> = {}) {
  return async (input: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
    const url = new URL(input);
    const key = `${init.method ?? 'GET'} ${url.pathname}`;
    const headers = { 'content-type': 'application/json', 'strict-transport-security': 'max-age=31536000' };
    if (url.protocol === 'http:') return new Response(null, { status: 308, headers: { location: `https://${url.host}${url.pathname}` } });
    if (key in overrides) return new Response('{}', { status: overrides[key], headers });
    if (key === 'GET /api/status') return new Response(JSON.stringify({ status: 'ONLINE' }), { status: 200, headers });
    if (PROTECTED_ROUTES.includes(url.pathname)) {
      return new Response(JSON.stringify({ error: 'Missing authenticated device session' }), { status: 401, headers });
    }
    return new Response(JSON.stringify({ error: 'Not available on the public address' }), { status: 404, headers });
  };
}

const closedPorts = async () => false;

test('verify-deploy passes a correctly locked-down deployment', async () => {
  const results: Result[] = await verifyDeployment({ url: URL_UNDER_TEST, fetchImpl: fakeDeployment(), portOpen: closedPorts });
  assert.deepEqual(results.filter((r) => !r.ok), []);
  // status + HSTS + protected routes + forged session + owner routes + redirect + two ports
  assert.equal(results.length, 2 + PROTECTED_ROUTES.length + 1 + OWNER_ROUTES.length + 1 + 2);
});

test('verify-deploy fails when a device route or owner route is open, or a core port is exposed', async () => {
  const results: Result[] = await verifyDeployment({
    url: URL_UNDER_TEST, fetchImpl: fakeDeployment({ 'GET /api/tasks': 200, 'POST /api/owner/login': 400 }),
    portOpen: async (_host: string, port: number) => port === 3000,
  });
  const failed = results.filter((r) => !r.ok).map((r) => r.name);
  assert.ok(failed.includes('GET /api/tasks without a session is 401'));
  assert.ok(failed.includes('POST /api/owner/login is not on the public address (404)'));
  assert.ok(failed.includes('core port 3000 not reachable from the internet'));
  assert.ok(!failed.includes('core port 3001 not reachable from the internet'));
});

test('verify-deploy compares the deployed commit and refuses plain-http URLs', async () => {
  const sha = 'a'.repeat(40);
  const match: Result[] = await verifyDeployment({ url: URL_UNDER_TEST, fetchImpl: fakeDeployment(), portOpen: closedPorts, expectSha: sha, deployedSha: sha.slice(0, 12) });
  assert.equal(match.find((r) => r.name === 'deployed commit matches')?.ok, true);
  const mismatch: Result[] = await verifyDeployment({ url: URL_UNDER_TEST, fetchImpl: fakeDeployment(), portOpen: closedPorts, expectSha: sha, deployedSha: 'b'.repeat(40) });
  assert.equal(mismatch.find((r) => r.name === 'deployed commit matches')?.ok, false);
  const unknown: Result[] = await verifyDeployment({ url: URL_UNDER_TEST, fetchImpl: fakeDeployment(), portOpen: closedPorts, expectSha: sha, deployedSha: 'unknown' });
  assert.equal(unknown.find((r) => r.name === 'deployed commit matches')?.ok, false);
  await assert.rejects(() => verifyDeployment({ url: 'http://jarvis.example.com' }), /https/);
});

test('verify-deploy reports an unreachable deployment as failed checks, not a crash', async () => {
  const results: Result[] = await verifyDeployment({
    url: URL_UNDER_TEST, portOpen: closedPorts, fetchImpl: async () => { throw new Error('connect ETIMEDOUT'); },
  });
  assert.ok(results.length > 0);
  assert.ok(results.every((r) => r.name.startsWith('core port') || !r.ok));
});
