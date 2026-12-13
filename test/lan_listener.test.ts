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
    '/api/enrollment/approve', '/api/device/revoke-all', '/api/audit', '/companion', '/', '/hud/index.html', '/api/../api/owner/login']) {
    assert.equal(checkLanRequest(fakeReq('192.168.1.50', '192.168.1.20:3443', path), config)?.status, 404, path);
  }
  assert.equal(LAN_ALLOWED_PATHS.has('/api/owner/recovery'), false);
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
