import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { checkLanRequest, isPrivateIPv4, LAN_ALLOWED_PATHS, readLanListenerConfig, type LanListenerConfig } from '../src/server/lanListener.js';
import { JarvisServer } from '../src/server/server.js';
import { TOTP } from 'otpauth';
import { Permission } from '../src/core/types.js';
import { CryptoUtil } from '../src/crypto/crypto.js';

function tlsFiles(dir: string): { cert: string; key: string } {
  const cert = join(dir, 'c.pem'); const key = join(dir, 'k.pem');
  writeFileSync(cert, 'cert'); writeFileSync(key, 'key');
  return { cert, key };
}

const config: LanListenerConfig = { host: '192.168.1.20', port: 3443, tls: { cert: Buffer.from(''), key: Buffer.from('') } };
function fakeReq(remoteAddress: string, host: string | undefined, url: string): IncomingMessage {
  return { socket: { remoteAddress }, headers: host === undefined ? {} : { host }, url } as unknown as IncomingMessage;
}

test('private IPv4 detection covers RFC 1918 only', () => {
  for (const a of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.29.185', '::ffff:192.168.1.2']) assert.equal(isPrivateIPv4(a), true, a);
  for (const a of ['127.0.0.1', '0.0.0.0', '8.8.8.8', '172.32.0.1', '172.15.0.1', '::1', 'fe80::1', '', undefined]) assert.equal(isPrivateIPv4(a), false, String(a));
});

test('LAN listener config is off by default and refuses unsafe settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lan-cfg-'));
  try {
    const { cert, key } = tlsFiles(dir);
    assert.equal(readLanListenerConfig({}, 3000), undefined);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '0.0.0.0', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000), /private IPv4/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '203.0.113.5', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000), /private IPv4/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '127.0.0.1', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000), /private IPv4/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '192.168.1.20' }, 3000), /HTTPS only/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '192.168.1.20', JARVIS_LAN_TLS_CERT: cert }, 3000), /HTTPS only/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '192.168.1.20', JARVIS_LAN_PORT: '3000', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000), /differ from PORT/);
    assert.throws(() => readLanListenerConfig({ JARVIS_LAN_HOST: '192.168.1.20', JARVIS_LAN_PORT: 'x', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000), /JARVIS_LAN_PORT/);
    const ok = readLanListenerConfig({ JARVIS_LAN_HOST: '192.168.1.20', JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key }, 3000);
    assert.equal(ok?.host, '192.168.1.20');
    assert.equal(ok?.port, 3443);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LAN gate allows only private clients, its own Host name and the companion device API', () => {
  assert.equal(checkLanRequest(fakeReq('192.168.1.50', '192.168.1.20:3443', '/api/session'), config), null);
  assert.equal(checkLanRequest(fakeReq('::ffff:10.1.2.3', '192.168.1.20:3443', '/api/sync/pull?x=1'), config), null);
  assert.equal(checkLanRequest(fakeReq('8.8.8.8', '192.168.1.20:3443', '/api/session'), config)?.status, 403);
  assert.equal(checkLanRequest(fakeReq('192.168.1.50', 'evil.example:3443', '/api/session'), config)?.status, 403);
  assert.equal(checkLanRequest(fakeReq('192.168.1.50', '127.0.0.1:3000', '/api/session'), config)?.status, 403);
  assert.equal(checkLanRequest(fakeReq('192.168.1.50', undefined, '/api/session'), config)?.status, 403);
  // Host-only and owner/admin surfaces are not routable on the LAN listener at all.
  for (const path of ['/api/owner/login', '/api/owner/recovery', '/api/enrollment/challenge', '/api/enrollment/transactions',
    '/api/enrollment/approve', '/api/device/revoke-all', '/api/audit', '/companion', '/api/../api/owner/login']) {
    assert.equal(checkLanRequest(fakeReq('192.168.1.50', '192.168.1.20:3443', path), config)?.status, 404, path);
  }
  assert.equal(LAN_ALLOWED_PATHS.has('/api/owner/recovery'), false);
});

test('LAN gate serves the phone HUD and admits other API calls only with a live signed session', () => {
  const lan = (path: string, method = 'GET', headers: Record<string, string> = {}) => {
    const req = fakeReq('192.168.1.50', '192.168.1.20:3443', path) as unknown as { method: string; headers: Record<string, string> };
    req.method = method; Object.assign(req.headers, headers);
    return req as unknown as Parameters<typeof checkLanRequest>[0];
  };
  const live = (id: string) => id === 'live-session';
  const signed = { 'x-session-id': 'live-session', 'x-request-signature': 'sig' };
  for (const path of ['/', '/hud', '/hud/hud.js', '/hud/local-wakeword/status', '/gesture/gesture-recognition.js', '/deviceCrypto.js', '/api/status', '/api/voice/status']) {
    assert.equal(checkLanRequest(lan(path), config, live), null, path);
  }
  assert.equal(checkLanRequest(lan('/hud/hud.js', 'POST'), config, live)?.status, 404, 'static files are GET only');
  assert.equal(checkLanRequest(lan('/api/audit'), config, live)?.status, 404, 'unsigned');
  assert.equal(checkLanRequest(lan('/api/audit', 'GET', { ...signed, 'x-session-id': 'made-up' }), config, live)?.status, 404, 'unknown session');
  assert.equal(checkLanRequest(lan('/api/audit', 'GET', signed), config)?.status, 404, 'no session checker means refuse');
  assert.equal(checkLanRequest(lan('/api/audit', 'GET', signed), config, live), null);
  assert.equal(checkLanRequest(lan('/api/voice/transcribe', 'POST', signed), config, live), null);
  assert.equal(checkLanRequest(lan('/api/security/totp/status', 'GET', signed), config, live), null);
  for (const path of ['/studio', '/studio/', '/studio/studio.js']) assert.equal(checkLanRequest(lan(path), config, live), null, path);
  assert.equal(checkLanRequest(lan('/api/studio/conversations', 'POST', signed), config, live), null, 'owner Studio API with a live session');
  assert.equal(checkLanRequest(lan('/api/studio/conversations'), config, live)?.status, 404, 'unsigned Studio API');
  for (const path of ['/api/standalone-studio/chat', '/api/owner/login', '/api/owner/recovery',
    '/api/enrollment/approve', '/api/enrollment/transactions', '/api/device/revoke', '/api/device/revoke-all', '/api/security/totp/setup', '/companion']) {
    assert.equal(checkLanRequest(lan(path, 'POST', signed), config, live)?.status, 404, path);
  }
});

function privateAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) if (item.family === 'IPv4' && !item.internal && isPrivateIPv4(item.address)) return item.address;
  }
  return undefined;
}

function opensslAvailable(): boolean {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

function get(host: string, port: number, path: string, ca: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host, port, path, method: 'GET', ca, timeout: 10_000 }, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject); req.end();
  });
}

const lanIp = privateAddress();
test('JARVIS server serves the device API over native TLS on the LAN address', { skip: !lanIp ? 'no private IPv4 interface' : !opensslAvailable() ? 'openssl not available' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lan-live-'));
  const saved = { ...process.env };
  try {
    const cert = join(dir, 'cert.pem'); const key = join(dir, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=jarvis-lan-test',
      '-addext', `subjectAltName=IP:${lanIp}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const [mainPort, lanPort] = [await freePort(), await freePort()];
    Object.assign(process.env, { JARVIS_LAN_HOST: lanIp, JARVIS_LAN_PORT: String(lanPort), JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key });
    const server = new JarvisServer(mainPort, join(dir, 'audit.log'), join(dir, 'state'));
    await server.start();
    try {
      assert.equal(server.lanAddress()?.port, lanPort);
      const ca = Buffer.from(execFileSync('openssl', ['x509', '-in', cert]));
      const health = await get(lanIp!, lanPort, '/api/health', ca);
      // Reached the shared handler over TLS (not refused by the Host check); its own authentication still applies.
      assert.equal(health.status, 401);
      assert.doesNotMatch(health.body, /Host not allowed/);
      const owner = await get(lanIp!, lanPort, '/api/owner/login', ca);
      assert.equal(owner.status, 404);
      const page = await get(lanIp!, lanPort, '/companion', ca);
      assert.equal(page.status, 404);
    } finally {
      await server.stop();
    }
  } finally {
    for (const k of ['JARVIS_LAN_HOST', 'JARVIS_LAN_PORT', 'JARVIS_LAN_TLS_CERT', 'JARVIS_LAN_TLS_KEY']) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

function lanCall(host: string, port: number, method: string, path: string, ca: Buffer, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpsRequest({ host, port, path, method, ca, timeout: 10_000, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
      res.on('end', () => { let json: any = text; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, json }); });
    });
    req.on('error', reject); if (payload) req.write(payload); req.end();
  });
}

test('an Android phone enrolls, opens a session and sends signed requests over the LAN listener', { skip: !lanIp ? 'no private IPv4 interface' : !opensslAvailable() ? 'openssl not available' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lan-enroll-'));
  const saved = { ...process.env };
  const ownerToken = 'test-owner-token-lan-enrollment-0123456789abcdef';
  const originalNow = Date.now;
  let now = originalNow();
  try {
    const cert = join(dir, 'cert.pem'); const key = join(dir, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=jarvis-lan-test',
      '-addext', `subjectAltName=IP:${lanIp}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const ca = Buffer.from(execFileSync('openssl', ['x509', '-in', cert]));
    const [mainPort, lanPort] = [await freePort(), await freePort()];
    Object.assign(process.env, { JARVIS_LAN_HOST: lanIp, JARVIS_LAN_PORT: String(lanPort), JARVIS_LAN_TLS_CERT: cert, JARVIS_LAN_TLS_KEY: key, JARVIS_OWNER_CONTROL_TOKEN: ownerToken });
    const server = new JarvisServer(mainPort, join(dir, 'audit.log'), join(dir, 'devices.json'));
    Date.now = () => now;
    await server.start();
    try {
      // Owner device on the laptop (loopback), with TOTP enabled, as the /companion page does it.
      const ownerKeys = CryptoUtil.generateEd25519KeyPair();
      const challenge = server.getService().identity.createEnrollmentChallenge([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE]);
      const ownerDevice = server.getService().identity.enrollDevice(challenge.challengeToken, 'Owner laptop', ownerKeys.publicKey);
      const ownerNonce = CryptoUtil.randomToken(16);
      const ownerSession = server.getService().identity.createSession(ownerDevice.deviceId!, CryptoUtil.signData(`SESSION_REQUEST:${now}:${ownerNonce}`, ownerKeys.privateKey), now, ownerNonce);
      assert.equal(ownerSession.success, true);
      const ownerHeaders = (method: string, path: string, body?: unknown) => {
        const ts = Date.now(); const n = CryptoUtil.randomToken(16);
        return { 'Content-Type': 'application/json', 'x-session-id': ownerSession.sessionId!, 'x-request-timestamp': String(ts), 'x-request-nonce': n,
          'x-request-signature': CryptoUtil.signData(CryptoUtil.buildCanonicalRequestString(method, path, ownerSession.sessionId!, ts, n, body), ownerKeys.privateKey) };
      };
      const local = (path: string, body: unknown) => fetch(`http://127.0.0.1:${mainPort}${path}`, { method: 'POST', headers: ownerHeaders('POST', path, body), body: JSON.stringify(body) });
      const totp = (secret: string) => new TOTP({ issuer: 'JARVIS', label: 'JARVIS Owner', algorithm: 'SHA1', digits: 6, period: 30, secret }).generate({ timestamp: now });
      const setup = await (await local('/api/security/totp/setup', {})).json() as { secret: string };
      now += 30_000;
      assert.equal((await local('/api/security/totp/verify-setup', { code: totp(setup.secret) })).status, 200);
      now += 30_000;
      const txResponse = await local('/api/enrollment/transactions', { totpCode: totp(setup.secret) });
      assert.equal(txResponse.status, 201);
      const tx = await txResponse.json() as { transactionId: string; code: string; link: string };
      // The QR link carries the phone-facing HTTPS address, so the phone does not have to type it.
      const link = new URL(tx.link.replace('jarvis://', 'https://'));
      assert.equal(link.searchParams.get('server'), `https://${lanIp}:${lanPort}`);
      assert.equal(link.searchParams.get('transaction'), tx.transactionId);

      // Phone side: everything over https://<lan ip>:<lan port>, signed exactly like JarvisApiClient.kt.
      const phone = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => lanCall(lanIp!, lanPort, method, path, ca, body, headers);
      const details = await phone('POST', '/api/enrollment/details', { transactionId: tx.transactionId, code: tx.code });
      assert.equal(details.status, 200, JSON.stringify(details.json));
      const phoneKeys = CryptoUtil.generateEd25519KeyPair();
      const name = 'Pixel test phone'; const platform = 'Android';
      const requestHash = CryptoUtil.canonicalHash({ transactionId: tx.transactionId, name, platform, publicKey: phoneKeys.publicKey, permissions: details.json.permissions, expiresAt: details.json.expiresAt });
      const proofSignature = CryptoUtil.signData(`JARVIS_ENROLLMENT_V1:${tx.transactionId}:${requestHash}:${tx.code}`, phoneKeys.privateKey);
      const exchange = await phone('POST', '/api/enrollment/exchange', { transactionId: tx.transactionId, code: tx.code, name, platform, publicKey: phoneKeys.publicKey, proofSignature });
      assert.equal(exchange.status, 202, JSON.stringify(exchange.json));
      assert.equal(exchange.json.state, 'AWAITING_OWNER_AUTHORIZATION');

      // Owner approves on the laptop with a fresh authenticator code.
      now += 30_000;
      const approval = await local('/api/enrollment/approve', { transactionId: tx.transactionId, requestHash, totpCode: totp(setup.secret) });
      assert.equal(approval.status, 200);

      const status = await phone('POST', '/api/enrollment/status', { transactionId: tx.transactionId, code: tx.code });
      assert.equal(status.json.state, 'ENROLLED');
      const expectedId = 'dev-' + CryptoUtil.sha256(phoneKeys.publicKey).slice(0, 16);
      assert.equal(status.json.deviceId, expectedId, 'device id must match the Android DeviceKeyStore derivation');

      const ts = Date.now(); const nonce = CryptoUtil.randomToken(16);
      const session = await phone('POST', '/api/session', { deviceId: status.json.deviceId, timestamp: ts, nonce, signature: CryptoUtil.signData(`SESSION_REQUEST:${ts}:${nonce}`, phoneKeys.privateKey) });
      assert.equal(session.status, 200, JSON.stringify(session.json));
      const sid = session.json.sessionId as string;
      const signed = (method: string, path: string, body?: unknown) => {
        const t = Date.now(); const n = CryptoUtil.randomToken(16);
        return { 'x-session-id': sid, 'x-request-timestamp': String(t), 'x-request-nonce': n,
          'x-request-signature': CryptoUtil.signData(CryptoUtil.buildCanonicalRequestString(method, path, sid, t, n, body), phoneKeys.privateKey) };
      };
      const tasks = await phone('GET', '/api/tasks', undefined, signed('GET', '/api/tasks'));
      assert.equal(tasks.status, 200, JSON.stringify(tasks.json));
      const ask = { text: 'What is the OS version?' };
      const reply = await phone('POST', '/api/request', ask, signed('POST', '/api/request', ask));
      assert.notEqual(reply.status, 401, JSON.stringify(reply.json));
      assert.notEqual(reply.status, 404, JSON.stringify(reply.json));
      const unsigned = await phone('POST', '/api/request', ask);
      assert.equal(unsigned.status, 401);

      // The phone app's built-in HUD view: pages load over the LAN, and HUD API calls outside the
      // companion allowlist work when signed with the phone's live session (and only then).
      const hud = await phone('GET', '/');
      assert.equal(hud.status, 200);
      assert.match(String(hud.json), /deviceCrypto\.js/);
      assert.equal((await phone('GET', '/hud/hud.js')).status, 200);
      const totpStatus = await phone('GET', '/api/security/totp/status', undefined, signed('GET', '/api/security/totp/status'));
      // Routed and signature-verified; this test phone lacks device:manage, so the route itself answers 403.
      assert.equal(totpStatus.status, 403, JSON.stringify(totpStatus.json));
      assert.match(totpStatus.json.error, /not authorized for this security operation/);
      assert.equal((await phone('GET', '/api/security/totp/status')).status, 404, 'unsigned HUD API call is not routable');
      const studioPage = await phone('GET', '/studio/');
      assert.equal(studioPage.status, 200, 'the Studio page is served on the phone listener (no loopback redirect)');
      assert.match(String(studioPage.json), /studio\.js/);
      const studio = await phone('GET', '/api/studio/config', undefined, signed('GET', '/api/studio/config'));
      assert.equal(studio.status, 403, 'Studio is routed but still requires the owner (device-management) permission');
      assert.equal((await phone('GET', '/api/studio/config')).status, 404, 'unsigned Studio API is not routable');
      const approve = { transactionId: tx.transactionId };
      assert.equal((await phone('POST', '/api/enrollment/approve', approve, signed('POST', '/api/enrollment/approve', approve))).status, 404);
    } finally {
      Date.now = originalNow;
      await server.stop();
    }
  } finally {
    Date.now = originalNow;
    for (const k of ['JARVIS_LAN_HOST', 'JARVIS_LAN_PORT', 'JARVIS_LAN_TLS_CERT', 'JARVIS_LAN_TLS_KEY', 'JARVIS_OWNER_CONTROL_TOKEN']) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});
