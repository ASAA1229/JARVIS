#!/usr/bin/env node
// Verifies a hosted JARVIS companion core (deploy/oracle) from the outside, with no credentials:
//   - the public status endpoint answers ONLINE over HTTPS (with HSTS);
//   - every device route refuses a caller without an enrolled device session (401), also with a forged session;
//   - owner-token routes are not reachable on the public address (404);
//   - plain HTTP is redirected to HTTPS, and the core ports (3000 edge, 3001 loopback) are not open on the host;
//   - optionally, the deployed commit (image label read on the VM) equals the expected commit.
//
//   node scripts/verify-deploy.mjs [--url https://jarvis.<ip>.sslip.io] [--expect-sha <sha> --deployed-sha <sha>]
//
// The deployed commit is not served over HTTP on purpose. Read it on the VM with
//   docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' jarvis-jarvis-1
// Exit code 0 when every check passes, 1 otherwise. Prints no secrets (it has none).
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

export const DEFAULT_URL = 'https://jarvis.129-203-101-218.sslip.io';
/** Device routes that must answer 401 without a session (GET). */
export const PROTECTED_ROUTES = ['/api/health', '/api/tasks', '/api/devices', '/api/memory', '/api/events', '/api/notifications', '/api/sync/overview'];
/** Host-only owner routes that must not exist on the public address (POST). */
export const OWNER_ROUTES = ['/api/owner/login', '/api/owner/recovery', '/api/enrollment/challenge'];
export const CORE_PORTS = [3000, 3001];

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === '--url') options.url = value();
    else if (arg === '--expect-sha') options.expectSha = value();
    else if (arg === '--deployed-sha') options.deployedSha = value();
    else if (arg === '--timeout-ms') options.timeoutMs = Number(value());
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

/** True when a TCP connection to host:port succeeds within timeoutMs. */
export function tcpOpen(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Runs every check and returns [{ name, ok, detail }]. `allowHttp` and `checkPorts`/`checkRedirect` exist for the
 * unit test, which runs against a local plain-HTTP stand-in.
 */
export async function verifyDeployment({
  url = DEFAULT_URL, expectSha, deployedSha, timeoutMs = 15000, fetchImpl = fetch, portOpen = tcpOpen,
  allowHttp = false, checkPorts = true, checkRedirect = true,
} = {}) {
  const base = new URL(url);
  if (base.protocol !== 'https:' && !allowHttp) throw new Error('--url must be https://');
  const origin = base.origin;
  const results = [];
  const record = (name, ok, detail) => results.push({ name, ok, detail });
  const call = async (method, path, headers = {}, redirect = 'follow', target = origin) => {
    const response = await fetchImpl(`${target}${path}`, {
      method, headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: method === 'POST' ? '{}' : undefined, redirect, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, json };
  };
  const attempt = async (name, fn) => {
    try { await fn(); } catch (error) { record(name, false, error instanceof Error ? error.message : String(error)); }
  };

  await attempt('status endpoint ONLINE', async () => {
    const { status, headers, json } = await call('GET', '/api/status');
    record('status endpoint ONLINE', status === 200 && json?.status === 'ONLINE', `HTTP ${status}, status=${json?.status}`);
    if (base.protocol === 'https:') {
      const hsts = headers.get('strict-transport-security') ?? '';
      record('HSTS header on the public address', /max-age=\d+/.test(hsts), hsts || 'missing');
    }
  });
  for (const path of PROTECTED_ROUTES) {
    await attempt(`GET ${path} without a session`, async () => {
      const { status } = await call('GET', path);
      record(`GET ${path} without a session is 401`, status === 401, `HTTP ${status}`);
    });
  }
  await attempt('forged session', async () => {
    const { status } = await call('GET', '/api/tasks', { 'X-Session-Id': 'verify-deploy-forged', 'X-Request-Signature': 'forged' });
    record('GET /api/tasks with a forged session is refused', status >= 400 && status < 500, `HTTP ${status}`);
  });
  for (const path of OWNER_ROUTES) {
    await attempt(`POST ${path}`, async () => {
      const { status } = await call('POST', path);
      record(`POST ${path} is not on the public address (404)`, status === 404, `HTTP ${status}`);
    });
  }
  if (checkRedirect && base.protocol === 'https:') {
    await attempt('HTTP redirects to HTTPS', async () => {
      const { status, headers } = await call('GET', '/api/status', {}, 'manual', `http://${base.host}`);
      const location = headers.get('location') ?? '';
      record('plain HTTP redirects to HTTPS', status >= 300 && status < 400 && location.startsWith('https://'), `HTTP ${status} -> ${location || 'no location'}`);
    });
  }
  if (checkPorts) {
    for (const port of CORE_PORTS) {
      const open = await portOpen(base.hostname, port);
      record(`core port ${port} not reachable from the internet`, !open, open ? 'OPEN' : 'closed/filtered');
    }
  }
  if (expectSha || deployedSha) {
    const ok = Boolean(expectSha && deployedSha) && deployedSha.toLowerCase().startsWith(expectSha.toLowerCase().slice(0, 12))
      && expectSha.toLowerCase().startsWith(deployedSha.toLowerCase().slice(0, 12));
    record('deployed commit matches', ok, `expected ${expectSha ?? '(none)'}, deployed ${deployedSha ?? '(none)'}`);
  }
  return results;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/verify-deploy.mjs [--url https://host] [--expect-sha <sha> --deployed-sha <sha>] [--timeout-ms 15000]');
    return 0;
  }
  const url = options.url ?? process.env.JARVIS_DEPLOY_URL ?? DEFAULT_URL;
  console.log(`Verifying ${url}`);
  const results = await verifyDeployment({ ...options, url });
  for (const { name, ok, detail } of results) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${detail})`);
  const failed = results.filter((result) => !result.ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed` : `All ${results.length} checks passed`);
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
