import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOTP } from 'otpauth';
import {
  checkEdgeRequest, EDGE_EXTRA_PATHS, edgeClientAddress, normalizeAddress, parsePublicUrl, parseTrustedProxies, readEdgeListenerConfig, runningInContainer, TrustedProxies,
} from '../src/server/edgeListener.js';
import { LAN_ALLOWED_PATHS } from '../src/server/lanListener.js';
import { JarvisServer } from '../src/server/server.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { PHONE_SERVER_URL } from '../src/core/deviceSecurity.js';
import { readOidcConfig } from '../src/identity/ssoOidc.js';

const PUBLIC = 'https://jarvis.203-0-113-5.sslip.io';
const PUBLIC_HOST = 'jarvis.203-0-113-5.sslip.io';

test('edge config is off by default and refuses unsafe settings', () => {
  assert.equal(readEdgeListenerConfig({}, 3001), undefined);
  const base = { JARVIS_EDGE_PORT: '3000', JARVIS_PUBLIC_URL: PUBLIC, JARVIS_TRUSTED_PROXIES: 'caddy' };
  const ok = readEdgeListenerConfig(base, 3001, [], undefined, false);
  assert.equal(ok?.host, '127.0.0.1', 'loopback unless JARVIS_EDGE_HOST is set');
  assert.equal(ok?.port, 3000);
  assert.equal(ok?.publicUrl, PUBLIC);
  assert.equal(ok?.publicHost, PUBLIC_HOST);
  assert.throws(() => readEdgeListenerConfig(base, 3000), /differ from PORT/);
  assert.throws(() => readEdgeListenerConfig(base, 3001, [3000]), /differ from PORT/);
  assert.throws(() => readEdgeListenerConfig({ ...base, JARVIS_EDGE_PORT: 'x' }, 3001), /JARVIS_EDGE_PORT/);
  assert.throws(() => readEdgeListenerConfig({ ...base, JARVIS_PUBLIC_URL: '' }, 3001), /JARVIS_PUBLIC_URL must be set/);
  assert.throws(() => readEdgeListenerConfig({ ...base, JARVIS_TRUSTED_PROXIES: '' }, 3001), /JARVIS_TRUSTED_PROXIES/);
  assert.throws(() => readEdgeListenerConfig({ ...base, JARVIS_EDGE_HOST: 'example.com' }, 3001), /JARVIS_EDGE_HOST/);
});

test('edge listener binds a non-loopback address only inside a container', () => {
  const base = { JARVIS_EDGE_PORT: '3000', JARVIS_PUBLIC_URL: PUBLIC, JARVIS_TRUSTED_PROXIES: 'caddy' };
  // Laptop / bare host: wildcard and LAN binds are refused, loopback is fine.
  for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.5']) {
    assert.throws(() => readEdgeListenerConfig({ ...base, JARVIS_EDGE_HOST: host }, 3001, [], undefined, false), /only inside a container/, host);
  }
  for (const host of ['127.0.0.1', '127.0.0.2', '::1']) {
    assert.equal(readEdgeListenerConfig({ ...base, JARVIS_EDGE_HOST: host }, 3001, [], undefined, false)?.host, host);
  }
  // Container (deploy/oracle compose): the wildcard bind is reachable only on the private docker networks.
  assert.equal(readEdgeListenerConfig({ ...base, JARVIS_EDGE_HOST: '0.0.0.0' }, 3001, [], undefined, true)?.host, '0.0.0.0');
  assert.equal(runningInContainer((path) => path === '/.dockerenv'), true);
  assert.equal(runningInContainer((path) => path === '/run/.containerenv'), true);
  assert.equal(runningInContainer(() => false), false);
});

test('public URL must be an https origin', () => {
  assert.deepEqual(parsePublicUrl('https://JARVIS.203-0-113-5.sslip.io/'), { origin: PUBLIC, host: PUBLIC_HOST });
  assert.equal(parsePublicUrl('https://jarvis.example.com:8443').host, 'jarvis.example.com:8443');
  for (const bad of ['http://jarvis.example.com', 'https://jarvis.example.com/app', 'https://u:p@jarvis.example.com', 'https://jarvis.example.com/?x=1', 'not a url']) {
    assert.throws(() => parsePublicUrl(bad), /JARVIS_PUBLIC_URL/, bad);
  }
});

test('trusted proxies accept IPs, CIDRs and docker service names but never "everyone"', async () => {
  assert.deepEqual(parseTrustedProxies('caddy, 172.18.0.0/16, 10.0.0.7, fd00::/64'), { entries: ['172.18.0.0/16', '10.0.0.7', 'fd00::/64'], hostnames: ['caddy'] });
  for (const bad of ['0.0.0.0/0', '10.0.0.0/7', '::/0', 'caddy.example.com', '10.0.0.1/33', 'a/b', '*']) {
    assert.throws(() => parseTrustedProxies(bad), /JARVIS_TRUSTED_PROXIES/, bad);
  }
  let answer: string[] | Error = ['172.20.0.5'];
  const proxies = new TrustedProxies(['10.1.0.0/16'], ['caddy'], async () => { if (answer instanceof Error) throw answer; return answer; });
  await proxies.start(60_000);
  try {
    assert.equal(proxies.has('172.20.0.5'), true);
    assert.equal(proxies.has('::ffff:172.20.0.5'), true, 'IPv4-mapped form');
    assert.equal(proxies.has('10.1.200.3'), true);
    assert.equal(proxies.has('10.2.0.1'), false);
    assert.equal(proxies.has(''), false);
    assert.equal(proxies.has(undefined), false);
    answer = new Error('dns down');
    await proxies.refresh();
    assert.equal(proxies.has('172.20.0.5'), true, 'a DNS failure keeps the last known address');
    answer = ['172.20.0.9'];
    await proxies.refresh();
    assert.equal(proxies.has('172.20.0.5'), false, 'a restarted proxy container replaces the old address');
    assert.equal(proxies.has('172.20.0.9'), true);
    answer = Object.assign(new Error('getaddrinfo ENOTFOUND caddy'), { code: 'ENOTFOUND' });
    await proxies.refresh();
    assert.equal(proxies.has('172.20.0.9'), false, 'a removed proxy container is forgotten (docker reuses its IP)');
    assert.equal(proxies.has('10.1.200.3'), true, 'fixed entries stay');
  } finally {
    proxies.stop();
  }
  assert.equal(normalizeAddress('::FFFF:10.0.0.1'), '10.0.0.1');
});

test('an unknown address re-resolves proxy names on demand, rate limited', async () => {
  let answer: string[] = [];
  let lookups = 0;
  let clock = 1_000;
  const proxies = new TrustedProxies([], ['caddy'], async () => { lookups += 1; return answer; });
  await proxies.start(60_000);
  try {
    assert.equal(lookups, 1);
    answer = ['172.20.0.7']; // the proxy container started after JARVIS
    assert.equal(proxies.has('172.20.0.7'), false, 'not known until the names are resolved again');
    assert.equal(await proxies.hasOrRefresh('172.20.0.7', 2_000, () => clock), true);
    assert.equal(lookups, 2);
    assert.equal(await proxies.hasOrRefresh('172.20.0.7', 2_000, () => clock), true, 'known address: no lookup');
    assert.equal(lookups, 2);
    assert.equal(await proxies.hasOrRefresh('172.20.0.99', 2_000, () => clock), false, 'a stranger stays refused');
    assert.equal(await proxies.hasOrRefresh('172.20.0.98', 2_000, () => clock), false);
    assert.equal(lookups, 2, 'within the interval of the last lookup, strangers trigger none');
    clock += 2_000;
    assert.equal(await proxies.hasOrRefresh('172.20.0.98', 2_000, () => clock), false);
    assert.equal(lookups, 3, 'one lookup once the interval has passed');
    assert.equal(await proxies.hasOrRefresh('not-an-ip', 2_000, () => clock + 10_000), false);
    assert.equal(lookups, 3, 'non-IP socket addresses never trigger a lookup');
  } finally {
    proxies.stop();
  }
  const fixedOnly = new TrustedProxies(['10.0.0.1'], [], async () => { throw new Error('must not resolve'); });
  assert.equal(await fixedOnly.hasOrRefresh('10.0.0.2'), false);
});

function fakeReq(remoteAddress: string, headers: Record<string, string>, url: string, method = 'GET'): IncomingMessage {
  return { socket: { remoteAddress }, headers, url, method } as unknown as IncomingMessage;
}

test('X-Forwarded-For is believed only from a trusted proxy, read right to left', () => {
  const trusted = new TrustedProxies(['172.18.0.2', '10.0.0.0/8'], []);
  assert.equal(edgeClientAddress(fakeReq('172.18.0.2', { 'x-forwarded-for': '198.51.100.7' }, '/'), trusted), '198.51.100.7');
  // The client can prepend anything; only the hop the proxy appended counts.
  assert.equal(edgeClientAddress(fakeReq('172.18.0.2', { 'x-forwarded-for': '127.0.0.1, 198.51.100.7' }, '/'), trusted), '198.51.100.7');
  assert.equal(edgeClientAddress(fakeReq('172.18.0.2', { 'x-forwarded-for': '198.51.100.7, 10.0.0.4' }, '/'), trusted), '198.51.100.7');
  assert.equal(edgeClientAddress(fakeReq('198.51.100.9', { 'x-forwarded-for': '127.0.0.1' }, '/'), trusted), '198.51.100.9', 'untrusted socket: header ignored');
  assert.equal(edgeClientAddress(fakeReq('172.18.0.2', { 'x-forwarded-for': 'garbage' }, '/'), trusted), '172.18.0.2');
});

test('edge gate: trusted proxy, HTTPS, public Host, and only the phone/companion surface', () => {
  const config = { publicHost: PUBLIC_HOST, trustedProxies: new TrustedProxies(['172.18.0.2'], []) };
  const live = (id: string) => id === 'live-session';
  const ok = { host: PUBLIC_HOST, 'x-forwarded-proto': 'https' };
  const signed = { ...ok, 'x-session-id': 'live-session', 'x-request-signature': 'sig' };
  const gate = (path: string, headers: Record<string, string> = ok, remote = '172.18.0.2', method = 'GET') =>
    checkEdgeRequest(fakeReq(remote, headers, path, method), config, live);

  assert.equal(gate('/api/status'), null);
  assert.equal(gate('/api/status', ok, '198.51.100.7')?.status, 403, 'direct connection bypassing the proxy');
  assert.equal(gate('/api/status', { host: PUBLIC_HOST })?.status, 403, 'no X-Forwarded-Proto');
  assert.equal(gate('/api/status', { ...ok, 'x-forwarded-proto': 'http' })?.status, 403);
  assert.equal(gate('/api/status', { ...ok, 'x-forwarded-proto': 'https, http' })?.status, 403, 'the nearest proxy value wins');
  assert.equal(gate('/api/status', { ...ok, host: '127.0.0.1:3000' })?.status, 403, 'loopback Host is not the public host');
  assert.equal(gate('/api/status', { ...ok, host: 'evil.example' })?.status, 403);

  for (const path of ['/', '/hud', '/hud/hud.js', '/companion', '/app.js', '/style.css', '/deviceCrypto.js', '/api/session',
    '/api/enrollment/exchange', '/api/enrollment/status', '/api/enrollment/details', '/api/enrollment/redeem', '/api/sso/status',
    '/auth/sso/login', '/auth/callback']) {
    assert.equal(gate(path), null, path);
  }
  // Owner-token routes never pass, signed or not.
  for (const path of ['/api/owner/login', '/api/owner/recovery', '/api/enrollment/challenge', '/api/standalone-studio/login']) {
    assert.equal(gate(path, signed, '172.18.0.2', 'POST')?.status, 404, path);
  }
  // Owner device management needs a live signed session (the route still checks permission and TOTP).
  for (const path of ['/api/enrollment/transactions', '/api/enrollment/approve', '/api/security/totp/setup', '/api/device/revoke', '/api/audit']) {
    assert.equal(gate(path, ok, '172.18.0.2', 'POST')?.status, 404, `${path} unsigned`);
    assert.equal(gate(path, { ...signed, 'x-session-id': 'made-up' }, '172.18.0.2', 'POST')?.status, 404, `${path} unknown session`);
    assert.equal(gate(path, signed, '172.18.0.2', 'POST'), null, `${path} signed`);
  }
});

test('enrollment QR server address accepts the LAN listener and a public host, nothing else', () => {
  for (const url of ['https://192.168.1.20:3443', PUBLIC, 'https://jarvis.example.com:8443']) assert.match(url, PHONE_SERVER_URL, url);
  for (const url of ['http://jarvis.example.com', 'https://jarvis.example.com/x', 'https://localhost', 'https://jarvis.example.com?x', 'https://a@b.example']) {
    assert.doesNotMatch(url, PHONE_SERVER_URL, url);
  }
});

test('SSO redirects to the public address when the edge is on', () => {
  const env = { JARVIS_OIDC_ISSUER: 'https://sso.example.com', JARVIS_OIDC_CLIENT_ID: 'jarvis' };
  const local = readOidcConfig(env, 3001);
  const edge = readOidcConfig(env, 3001, PUBLIC);
  assert.equal(local.enabled && local.config.redirectUri, 'http://127.0.0.1:3001/auth/callback');
  assert.equal(edge.enabled && edge.config.redirectUri, `${PUBLIC}/auth/callback`);
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

/** Calls the edge listener the way Caddy does: plain HTTP, public Host, X-Forwarded-Proto/For. */
function viaProxy(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {},
  proxyHeaders: Record<string, string> = { host: PUBLIC_HOST, 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.7' }): Promise<{ status: number; json: any; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, path, method, timeout: 10_000,
      headers: { ...proxyHeaders, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
      res.on('end', () => { let json: any = text; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, json, headers: res.headers }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}

test('every API route reachable through the proxy refuses a caller without an enrolled device', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-edge-noauth-'));
  const saved = { ...process.env };
  try {
    const [mainPort, edgePort] = [await freePort(), await freePort()];
    Object.assign(process.env, {
      JARVIS_EDGE_PORT: String(edgePort), JARVIS_EDGE_HOST: '127.0.0.1', JARVIS_PUBLIC_URL: PUBLIC,
      JARVIS_TRUSTED_PROXIES: '127.0.0.1', JARVIS_OWNER_CONTROL_TOKEN: 'test-owner-token-edge-noauth-0123456789abcdef',
    });
    const server = new JarvisServer(mainPort, join(dir, 'audit.log'), join(dir, 'devices.json'));
    await server.start();
    try {
      // Public by design: the read-only status the HUD and health checks use.
      assert.equal((await viaProxy(edgePort, 'GET', '/api/status')).status, 200);
      const apiPaths = [...LAN_ALLOWED_PATHS, ...[...EDGE_EXTRA_PATHS].filter((path) => path.startsWith('/api/')),
        '/api/enrollment/transactions', '/api/enrollment/approve', '/api/security/totp/setup', '/api/device/revoke', '/api/audit',
        '/api/owner/login', '/api/owner/recovery', '/api/enrollment/challenge', '/api/standalone-studio/login'];
      const forged = { 'x-session-id': 'not-a-real-session', 'x-request-signature': 'forged' };
      for (const path of apiPaths) {
        if (path === '/api/sso/status') continue; // says only whether SSO is configured
        for (const method of ['GET', 'POST']) {
          for (const headers of [{}, forged]) {
            const { status, json } = await viaProxy(edgePort, method, path, method === 'POST' ? {} : undefined, headers);
            assert.ok(status >= 400,`${method} ${path} ${Object.keys(headers).length ? 'forged session' : 'no session'}: ${status} ${JSON.stringify(json)}`);
          }
        }
      }
    } finally {
      await server.stop();
    }
  } finally {
    for (const k of ['JARVIS_EDGE_PORT', 'JARVIS_EDGE_HOST', 'JARVIS_PUBLIC_URL', 'JARVIS_TRUSTED_PROXIES', 'JARVIS_OWNER_CONTROL_TOKEN']) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cloud VM flow through the proxy: bootstrap owner browser, add a phone with owner approval, owner routes stay host-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-edge-'));
  const saved = { ...process.env };
  const ownerToken = 'test-owner-token-edge-enrollment-0123456789abcdef';
  const originalNow = Date.now;
  let now = originalNow();
  try {
    const [mainPort, edgePort] = [await freePort(), await freePort()];
    Object.assign(process.env, {
      JARVIS_EDGE_PORT: String(edgePort), JARVIS_EDGE_HOST: '127.0.0.1', JARVIS_PUBLIC_URL: PUBLIC,
      // The test client plays the proxy; in production this is the Caddy container.
      JARVIS_TRUSTED_PROXIES: '127.0.0.1', JARVIS_OWNER_CONTROL_TOKEN: ownerToken,
    });
    const server = new JarvisServer(mainPort, join(dir, 'audit.log'), join(dir, 'devices.json'));
    Date.now = () => now;
    await server.start();
    try {
      assert.equal(server.edgeAddress()?.port, edgePort);
      const status = await viaProxy(edgePort, 'GET', '/api/status');
      assert.equal(status.status, 200);
      assert.equal(status.headers['strict-transport-security'], 'max-age=31536000');
      assert.equal((await viaProxy(edgePort, 'GET', '/api/status', undefined, {}, { host: PUBLIC_HOST })).status, 403, 'no forwarded proto');
      // The loopback listener still refuses the public Host name (DNS-rebinding defence unchanged).
      const loopbackWithPublicHost = await viaProxy(mainPort, 'GET', '/api/status');
      assert.equal(loopbackWithPublicHost.status, 403);

      // Host-only owner routes are not reachable through the proxy, even with the real owner token.
      const ownerHeader = { 'x-owner-control-token': ownerToken };
      assert.equal((await viaProxy(edgePort, 'POST', '/api/owner/login', { ownerToken }, ownerHeader)).status, 404);
      assert.equal((await viaProxy(edgePort, 'POST', '/api/enrollment/challenge', {}, ownerHeader)).status, 404);
      assert.equal((await viaProxy(edgePort, 'POST', '/api/owner/recovery', { action: 'reset_authenticator', confirm: 'RECOVER' }, ownerHeader)).status, 404);

      // 1) Owner bootstrap on the server (what scripts/owner-bootstrap-link.mjs does over loopback).
      const bootstrap = await fetch(`http://127.0.0.1:${mainPort}/api/enrollment/challenge`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ownerHeader }, body: '{}' });
      assert.equal(bootstrap.status, 201);
      const { challengeToken } = await bootstrap.json() as { challengeToken: string };

      // 2) The owner's browser redeems it through the public address and opens a session.
      const browserKeys = CryptoUtil.generateEd25519KeyPair();
      const deviceName = 'Owner phone browser';
      const proofSignature = CryptoUtil.signData(`ENROLLMENT_PROOF:${challengeToken}:${deviceName}:${CryptoUtil.sha256(browserKeys.publicKey)}`, browserKeys.privateKey);
      const redeem = await viaProxy(edgePort, 'POST', '/api/enrollment/redeem', { challengeToken, deviceName, publicKey: browserKeys.publicKey, proofSignature });
      assert.equal(redeem.status, 200, JSON.stringify(redeem.json));
      const replay = await viaProxy(edgePort, 'POST', '/api/enrollment/redeem', { challengeToken, deviceName, publicKey: browserKeys.publicKey, proofSignature });
      assert.equal(replay.status, 400, 'a bootstrap challenge is single use');
      const openSession = async (deviceId: string, privateKey: string) => {
        const ts = Date.now(); const nonce = CryptoUtil.randomToken(16);
        const response = await viaProxy(edgePort, 'POST', '/api/session', { deviceId, timestamp: ts, nonce, signature: CryptoUtil.signData(`SESSION_REQUEST:${ts}:${nonce}`, privateKey) });
        assert.equal(response.status, 200, JSON.stringify(response.json));
        const sid = response.json.sessionId as string;
        return (method: string, path: string, body?: unknown) => {
          const t = Date.now(); const n = CryptoUtil.randomToken(16);
          return { 'x-session-id': sid, 'x-request-timestamp': String(t), 'x-request-nonce': n,
            'x-request-signature': CryptoUtil.signData(CryptoUtil.buildCanonicalRequestString(method, path, sid, t, n, body), privateKey) };
        };
      };
      const owner = await openSession(redeem.json.deviceId, browserKeys.privateKey);
      const ownerCall = (path: string, body: unknown) => viaProxy(edgePort, 'POST', path, body, owner('POST', path, body));

      // Bootstrap is closed now that a device exists.
      const second = await fetch(`http://127.0.0.1:${mainPort}/api/enrollment/challenge`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ownerHeader }, body: '{}' });
      assert.equal(second.status, 403);

      // 3) Authenticator setup and a phone enrollment transaction, from the owner browser through the proxy.
      const totp = (secret: string) => new TOTP({ issuer: 'JARVIS', label: 'JARVIS Owner', algorithm: 'SHA1', digits: 6, period: 30, secret }).generate({ timestamp: now });
      const setup = await ownerCall('/api/security/totp/setup', {});
      assert.equal(setup.status, 201);
      now += 30_000;
      assert.equal((await ownerCall('/api/security/totp/verify-setup', { code: totp(setup.json.secret) })).status, 200);
      now += 30_000;
      const tx = await ownerCall('/api/enrollment/transactions', { totpCode: totp(setup.json.secret) });
      assert.equal(tx.status, 201, JSON.stringify(tx.json));
      // The QR link points the phone at the public HTTPS host, not 127.0.0.1 or a LAN address.
      const link = new URL(String(tx.json.link).replace('jarvis://', 'https://'));
      assert.equal(link.searchParams.get('server'), PUBLIC);

      // 4) The phone exchanges through the proxy; nothing is enrolled until the owner approves.
      const phoneKeys = CryptoUtil.generateEd25519KeyPair();
      const details = await viaProxy(edgePort, 'POST', '/api/enrollment/details', { transactionId: tx.json.transactionId, code: tx.json.code });
      assert.equal(details.status, 200);
      const name = 'Pixel'; const platform = 'Android';
      const requestHash = CryptoUtil.canonicalHash({ transactionId: tx.json.transactionId, name, platform, publicKey: phoneKeys.publicKey, permissions: details.json.permissions, expiresAt: details.json.expiresAt });
      const exchange = await viaProxy(edgePort, 'POST', '/api/enrollment/exchange', {
        transactionId: tx.json.transactionId, code: tx.json.code, name, platform, publicKey: phoneKeys.publicKey,
        proofSignature: CryptoUtil.signData(`JARVIS_ENROLLMENT_V1:${tx.json.transactionId}:${requestHash}:${tx.json.code}`, phoneKeys.privateKey),
      });
      assert.equal(exchange.json.state, 'AWAITING_OWNER_AUTHORIZATION');
      const before = await viaProxy(edgePort, 'POST', '/api/enrollment/status', { transactionId: tx.json.transactionId, code: tx.json.code });
      assert.notEqual(before.json.state, 'ENROLLED');
      const noTotp = await ownerCall('/api/enrollment/approve', { transactionId: tx.json.transactionId, requestHash, totpCode: '000000' });
      assert.notEqual(noTotp.status, 200, 'approval needs a fresh authenticator code');
      now += 30_000;
      const approval = await ownerCall('/api/enrollment/approve', { transactionId: tx.json.transactionId, requestHash, totpCode: totp(setup.json.secret) });
      assert.equal(approval.status, 200, JSON.stringify(approval.json));
      const enrolled = await viaProxy(edgePort, 'POST', '/api/enrollment/status', { transactionId: tx.json.transactionId, code: tx.json.code });
      assert.equal(enrolled.json.state, 'ENROLLED');

      // 5) The phone works through the proxy with signed requests only.
      const phone = await openSession(enrolled.json.deviceId, phoneKeys.privateKey);
      assert.equal((await viaProxy(edgePort, 'GET', '/api/tasks', undefined, phone('GET', '/api/tasks'))).status, 200);
      assert.equal((await viaProxy(edgePort, 'GET', '/api/tasks')).status, 401);
    } finally {
      await server.stop();
    }
  } finally {
    Date.now = originalNow;
    for (const k of ['JARVIS_EDGE_PORT', 'JARVIS_EDGE_HOST', 'JARVIS_PUBLIC_URL', 'JARVIS_TRUSTED_PROXIES', 'JARVIS_OWNER_CONTROL_TOKEN']) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});
