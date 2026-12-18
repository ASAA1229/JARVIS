import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Permission } from '../src/core/types.js';
import { INTEGRATIONS } from '../src/integrations/catalog.js';
import { IntegrationHub } from '../src/integrations/hub.js';
import { pkceChallenge, resolveRedirectBase, SIGN_IN_TTL_MS, SocialConnectError, SocialConnector } from '../src/integrations/social/socialConnector.js';
import { SocialConnectRoutes } from '../src/server/socialConnectRoutes.js';

/** Social account linking against a fake platform (no real network, no real account). TEMPORARY / TEST DATA only. */
const OWNER = 'social-connect-test-owner-token-0123456789abcdef';
const SECRET = 'test-client-secret-value-xyz';
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function storePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-social-'));
  dirs.push(dir);
  return join(dir, 'social.enc');
}

const ENV = {
  JARVIS_X_CLIENT_ID: 'x-client-id', JARVIS_X_CLIENT_SECRET: SECRET,
  JARVIS_YOUTUBE_CLIENT_ID: 'yt-client-id', JARVIS_YOUTUBE_CLIENT_SECRET: SECRET,
  JARVIS_LINKEDIN_CLIENT_ID: 'li-client-id', JARVIS_LINKEDIN_CLIENT_SECRET: SECRET,
  JARVIS_INSTAGRAM_CLIENT_ID: 'ig-client-id', JARVIS_INSTAGRAM_CLIENT_SECRET: SECRET,
  JARVIS_FACEBOOK_CLIENT_ID: 'fb-client-id', JARVIS_FACEBOOK_CLIENT_SECRET: SECRET,
  PORT: '3999',
};

interface Call { url: string; method: string; headers: Headers; body: string }

/** One fake provider for every platform. Tokens are numbered so each issue is distinct. */
class FakePlatforms {
  calls: Call[] = [];
  issued = 0;
  valid = new Set<string>();
  refreshTokens = new Set<string>();
  verifyStatus: number | 'down' | null = null;
  revokeStatus = 200;
  tokenError: string | null = null;
  devicePolls = 0;
  telegram: 'ok' | 'rejected' = 'ok';

  fetch: typeof fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    this.calls.push({ url: url.toString(), method: init?.method ?? 'GET', headers, body });
    const form = new URLSearchParams(body);
    const issue = (withRefresh = true) => {
      const access = `ACCESS-${++this.issued}-tok`;
      this.valid.add(access);
      const refresh = withRefresh ? `REFRESH-${this.issued}-tok` : undefined;
      if (refresh) this.refreshTokens.add(refresh);
      return Response.json({ access_token: access, token_type: 'bearer', expires_in: 3600, ...(refresh ? { refresh_token: refresh } : {}), scope: 'users.read' });
    };
    if (url.hostname === 'api.telegram.org') {
      return this.telegram === 'ok' ? Response.json({ ok: true, result: { is_bot: true, username: 'jarvis_test_bot' } }) : Response.json({ ok: false }, { status: 401 });
    }
    if (url.pathname.endsWith('/device/code')) return Response.json({ device_code: 'DEVICE-CODE-1', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 });
    if (/oauth2\/revoke|\/revoke$/.test(url.pathname)) return new Response('{}', { status: this.revokeStatus });
    if (url.pathname.endsWith('/me/permissions')) return Response.json({ success: true });
    if (/token$|accessToken$|access_token$/.test(url.pathname)) {
      if (this.tokenError) return Response.json({ error: this.tokenError }, { status: 400 });
      const grant = form.get('grant_type') ?? url.searchParams.get('grant_type');
      if (grant === 'refresh_token') {
        if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return issue(false);
      }
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        return ++this.devicePolls < 2 ? Response.json({ error: 'authorization_pending' }, { status: 428 }) : issue();
      }
      return issue();
    }
    // Verification endpoints.
    if (this.verifyStatus === 'down') throw new TypeError('fetch failed');
    if (this.verifyStatus !== null) return new Response('{}', { status: this.verifyStatus });
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    return this.valid.has(bearer) ? Response.json({ data: { id: '1' } }) : new Response('{}', { status: 401 });
  }) as typeof fetch;
}

function make(options: { env?: Record<string, string>; now?: () => number; owner?: string | null; path?: string } = {}) {
  const platforms = new FakePlatforms();
  const path = options.path ?? storePath();
  const connector = new SocialConnector({
    ...(options.owner === null ? {} : { ownerControlToken: options.owner ?? OWNER }),
    storePath: path, env: options.env ?? ENV, fetch: platforms.fetch, ...(options.now ? { now: options.now } : {}),
  });
  return { connector, platforms, path };
}

async function connect(connector: SocialConnector, platform: 'x' | 'youtube' | 'linkedin' | 'instagram' | 'facebook') {
  const { authorizeUrl } = connector.startConnect(platform, 'device-1');
  const state = new URL(authorizeUrl).searchParams.get('state')!;
  return connector.completeConnect(platform, new URLSearchParams({ state, code: 'AUTH-CODE-123' }));
}

// ------------------------------------------------------------------ state and PKCE

test('connect: authorize URL carries state, S256 PKCE challenge and the loopback redirect; verifier is only sent to the token endpoint', async () => {
  const { connector, platforms } = make();
  const { authorizeUrl, redirectUri, expiresAt } = connector.startConnect('x', 'device-1');
  const url = new URL(authorizeUrl);
  assert.equal(url.origin + url.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(redirectUri, 'http://127.0.0.1:3999/api/integrations/social/x/callback');
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'tweet.read tweet.write users.read offline.access');
  const state = url.searchParams.get('state')!;
  assert.ok(state.length >= 43, 'state is 256-bit');
  assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + SIGN_IN_TTL_MS);
  assert.equal(authorizeUrl.includes(SECRET), false, 'the client secret never goes to the browser');

  await connector.completeConnect('x', new URLSearchParams({ state, code: 'AUTH-CODE-123' }));
  const exchange = platforms.calls.find((call) => call.url === 'https://api.x.com/2/oauth2/token')!;
  const verifier = new URLSearchParams(exchange.body).get('code_verifier')!;
  assert.equal(pkceChallenge(verifier), url.searchParams.get('code_challenge'));
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.match(exchange.headers.get('authorization') ?? '', /^Basic /, 'X confidential client uses HTTP Basic');
  assert.equal(new URLSearchParams(exchange.body).get('redirect_uri'), redirectUri);

  const li = new URL(connector.startConnect('linkedin', 'device-1').authorizeUrl);
  assert.equal(li.searchParams.get('code_challenge'), null, 'no PKCE where the platform does not support it');
  const yt = new URL(connector.startConnect('youtube', 'device-1').authorizeUrl);
  assert.equal(yt.searchParams.get('access_type'), 'offline');
  assert.ok(yt.searchParams.get('code_challenge'));
});

test('callback: unknown, reused, cross-platform, expired and denied sign-ins are rejected and nothing is stored', async () => {
  let now = 1_000_000;
  const { connector, platforms } = make({ now: () => now });
  const reject = (platform: 'x' | 'youtube', params: Record<string, string>) =>
    assert.rejects(connector.completeConnect(platform, new URLSearchParams(params)), (error: unknown) => error instanceof SocialConnectError && error.status === 400);

  await reject('x', { state: 'not-a-real-state-value-000000000', code: 'c' });
  await reject('x', { code: 'c' });

  const state1 = new URL(connector.startConnect('x', 'd').authorizeUrl).searchParams.get('state')!;
  await reject('youtube', { state: state1, code: 'c' });
  await reject('x', { state: state1, code: 'c' }); // consumed by the cross-platform attempt: single use

  const state2 = new URL(connector.startConnect('x', 'd').authorizeUrl).searchParams.get('state')!;
  now += SIGN_IN_TTL_MS + 1;
  await reject('x', { state: state2, code: 'c' });

  const state3 = new URL(connector.startConnect('x', 'd').authorizeUrl).searchParams.get('state')!;
  await reject('x', { state: state3, error: 'access_denied' });

  const state4 = new URL(connector.startConnect('x', 'd').authorizeUrl).searchParams.get('state')!;
  await connector.completeConnect('x', new URLSearchParams({ state: state4, code: 'c' }));
  await reject('x', { state: state4, code: 'c' }); // replay of a successful callback

  assert.equal(platforms.calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 1, 'only the valid callback reached the token endpoint');
  assert.equal(connector.pendingCount, 0);
});

test('connect: refuses to start without owner-supplied client credentials or without the secret store', async () => {
  const { connector } = make({ env: {} });
  assert.throws(() => connector.startConnect('linkedin', 'd'), (error: unknown) => error instanceof SocialConnectError && error.status === 409);
  // X allows a public client (PKCE, no secret); LinkedIn requires a secret.
  const publicX = make({ env: { JARVIS_X_CLIENT_ID: 'x-public', JARVIS_LINKEDIN_CLIENT_ID: 'li' } }).connector;
  assert.ok(publicX.startConnect('x', 'd').authorizeUrl);
  assert.throws(() => publicX.startConnect('linkedin', 'd'), SocialConnectError);
  const noOwner = make({ owner: null }).connector;
  assert.throws(() => noOwner.startConnect('x', 'd'), (error: unknown) => error instanceof SocialConnectError && error.status === 503);
});

test('redirect base: only loopback overrides are accepted', () => {
  assert.equal(resolveRedirectBase({ PORT: '4100' }), 'http://127.0.0.1:4100');
  assert.equal(resolveRedirectBase({ JARVIS_OAUTH_REDIRECT_BASE: 'https://localhost:8443/' }), 'https://localhost:8443');
  assert.equal(resolveRedirectBase({ JARVIS_OAUTH_REDIRECT_BASE: 'https://evil.example.com', PORT: '3000' }), 'http://127.0.0.1:3000');
});

// ------------------------------------------------------------------ status

test('status: not_configured, disconnected, connected only after a verified API call, and error states', async () => {
  const unconfigured = make({ env: {} }).connector;
  const nc = await unconfigured.status('linkedin');
  assert.equal(nc.state, 'not_configured');
  assert.match(nc.detail, /JARVIS_LINKEDIN_CLIENT_ID/);
  assert.equal((await make({ owner: null }).connector.status('x')).state, 'not_configured');

  const { connector, platforms } = make();
  assert.equal((await connector.status('x')).state, 'disconnected');
  await connect(connector, 'x');
  const ok = await connector.status('x', { fresh: true });
  assert.equal(ok.state, 'connected');
  assert.equal(ok.clientSource, 'env');
  const verifyCall = platforms.calls.at(-1)!;
  assert.equal(verifyCall.url, 'https://api.x.com/2/users/me');

  platforms.verifyStatus = 403;
  assert.equal((await connector.status('x', { fresh: true })).state, 'error');
  platforms.verifyStatus = 'down';
  const down = await connector.status('x', { fresh: true });
  assert.equal(down.state, 'error');
  assert.match(down.detail, /Could not reach/);
  platforms.verifyStatus = null;

  // Revoked at the platform: verification fails, a refresh is attempted once, then error (never "connected").
  platforms.valid.clear();
  platforms.refreshTokens.clear();
  const revoked = await connector.status('x', { fresh: true });
  assert.equal(revoked.state, 'error');
  assert.match(revoked.detail, /connect again/);
});

test('status: an expired token is refreshed with the refresh token before verification; results are cached briefly', async () => {
  let now = 5_000_000;
  const { connector, platforms } = make({ now: () => now });
  await connect(connector, 'youtube');
  assert.equal((await connector.status('youtube')).state, 'connected');
  const callsAfterFirst = platforms.calls.length;
  assert.equal((await connector.status('youtube')).state, 'connected');
  assert.equal(platforms.calls.length, callsAfterFirst, 'cached status makes no network call');

  now += 3600 * 1000; // access token expired
  const status = await connector.status('youtube');
  assert.equal(status.state, 'connected');
  const refresh = platforms.calls.find((call) => new URLSearchParams(call.body).get('grant_type') === 'refresh_token');
  assert.ok(refresh, 'refresh grant used');
  assert.equal(new URLSearchParams(refresh!.body).get('refresh_token'), 'REFRESH-1-tok');

  // Refresh rejected (invalid_grant) -> error asking the owner to connect again.
  now += 3600 * 1000;
  platforms.refreshTokens.clear();
  const expired = await connector.status('youtube');
  assert.equal(expired.state, 'error');
  assert.match(expired.detail, /expired or was revoked/);
});

// ------------------------------------------------------------------ storage and disconnect

test('storage: tokens and client secrets are encrypted at rest and survive a restart', async () => {
  const { connector, path } = make();
  connector.setClient('facebook', 'fb-store-client', 'store-secret-value-123');
  await connect(connector, 'youtube');
  const raw = readFileSync(path, 'utf8');
  for (const secret of ['ACCESS-1-tok', 'REFRESH-1-tok', 'store-secret-value-123', 'fb-store-client']) assert.equal(raw.includes(secret), false, secret);
  const restarted = make({ path });
  assert.equal((await restarted.connector.status('youtube')).state, 'error', 'stored token was loaded, but this fake platform rejects it: never reported connected');
  restarted.platforms.valid.add('ACCESS-1-tok');
  assert.equal((await restarted.connector.status('youtube', { fresh: true })).state, 'connected');
  assert.equal(make({ path, env: {}, owner: 'a-different-owner-token-0123456789abcdef' }).connector.clientFor('facebook'), null, 'a different owner token cannot read the store');
});

test('disconnect: revokes where the platform supports it, always deletes the local copy, and reports honestly', async () => {
  const { connector, platforms } = make();
  await connect(connector, 'youtube');
  const result = await connector.disconnect('youtube');
  assert.deepEqual(result, { removed: true, revoked: 'revoked' });
  const revoke = platforms.calls.find((call) => call.url === 'https://oauth2.googleapis.com/revoke')!;
  assert.equal(new URLSearchParams(revoke.body).get('token'), 'REFRESH-1-tok', 'Google revocation uses the refresh token');
  assert.equal((await connector.status('youtube', { fresh: true })).state, 'disconnected');
  assert.deepEqual(await connector.disconnect('youtube'), { removed: false, revoked: 'not_connected' });

  await connect(connector, 'x');
  platforms.revokeStatus = 500;
  const failed = await connector.disconnect('x');
  assert.equal(failed.removed, true);
  assert.equal(failed.revoked, 'failed');
  assert.equal((await connector.status('x', { fresh: true })).state, 'disconnected');

  await connect(connector, 'instagram');
  const ig = await connector.disconnect('instagram');
  assert.equal(ig.revoked, 'not_supported');
  assert.match(ig.note ?? '', /no revocation API/);

  await connect(connector, 'facebook');
  assert.equal((await connector.disconnect('facebook')).revoked, 'revoked');
  assert.equal(platforms.calls.at(-1)!.method, 'DELETE');
});

test('Meta: code exchange is upgraded to a long-lived token', async () => {
  const { connector, platforms } = make();
  await connect(connector, 'facebook');
  const upgrade = platforms.calls.find((call) => new URL(call.url).searchParams.get('grant_type') === 'fb_exchange_token');
  assert.ok(upgrade);
  assert.equal((await connector.status('facebook')).state, 'connected');
  await connect(connector, 'instagram');
  assert.ok(platforms.calls.some((call) => new URL(call.url).searchParams.get('grant_type') === 'ig_exchange_token'));
});

// ------------------------------------------------------------------ device code and Telegram

test('YouTube device code: pending until the owner approves, then connected and verified', async () => {
  let now = 9_000_000;
  const { connector } = make({ now: () => now });
  const started = await connector.startDeviceCode('youtube', 'device-1');
  assert.equal(started.userCode, 'ABCD-EFGH');
  assert.equal(started.verificationUrl, 'https://www.google.com/device');
  assert.equal(JSON.stringify(started).includes('DEVICE-CODE-1'), false, 'the device code stays server-side');
  assert.equal((await connector.pollDeviceCode('youtube', started.handle)).status, 'pending'); // too early: no call
  now += 5000;
  assert.equal((await connector.pollDeviceCode('youtube', started.handle)).status, 'pending');
  now += 5000;
  assert.equal((await connector.pollDeviceCode('youtube', started.handle)).status, 'connected');
  assert.equal((await connector.status('youtube')).state, 'connected');
  assert.equal((await connector.pollDeviceCode('youtube', started.handle)).status, 'expired');
  await assert.rejects(connector.startDeviceCode('x', 'd'), SocialConnectError);
});

test('Telegram: bot token is format-checked and verified with getMe before it is stored', async () => {
  const { connector, platforms } = make({ env: {} });
  assert.equal((await connector.status('telegram')).state, 'disconnected');
  await assert.rejects(connector.connectTelegramBot('not-a-token'), SocialConnectError);
  assert.equal(platforms.calls.length, 0);
  platforms.telegram = 'rejected';
  await assert.rejects(connector.connectTelegramBot('123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), /rejected/);
  assert.equal((await connector.status('telegram', { fresh: true })).state, 'disconnected');
  platforms.telegram = 'ok';
  assert.deepEqual(await connector.connectTelegramBot('123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), { botUsername: 'jarvis_test_bot' });
  const status = await connector.status('telegram', { fresh: true });
  assert.equal(status.state, 'connected');
  assert.equal(status.detail.includes('AAAAAAAA'), false);
  platforms.telegram = 'rejected';
  assert.equal((await connector.status('telegram', { fresh: true })).state, 'error');
  const result = await connector.disconnect('telegram');
  assert.equal(result.revoked, 'not_supported');
  assert.equal((await connector.status('telegram', { fresh: true })).state, 'disconnected');
});

// ------------------------------------------------------------------ routes, audit and hub

async function startRoutes(connector: SocialConnector, authorized = true) {
  const audit: Array<{ type: string; details: Record<string, unknown>; deviceId?: string }> = [];
  const routes = new SocialConnectRoutes({
    connector,
    jarvis: { audit: { record: (type: string, details: Record<string, unknown>, deviceId?: string) => { audit.push({ type, details, ...(deviceId ? { deviceId } : {}) }); } } } as never,
    readJsonBody: (req: IncomingMessage) => new Promise((resolve, reject) => {
      let data = ''; req.on('data', (c) => { data += c; }); req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    }),
    authorize: () => authorized ? { valid: true, device: { id: 'owner-device', permissions: [Permission.DEVICE_MANAGE] } as never } : { valid: false, error: 'Signed request authentication failed' },
    json: (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); },
  });
  const server: Server = createServer((req, res) => { void routes.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/integrations/social`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-session-id': 's', connection: 'close' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, text: await response.text() };
  };
  return { call, audit, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('routes: owner session required; tokens, codes, state and secrets never appear in responses or audit records', async () => {
  const { connector } = make();
  const denied = await startRoutes(connector, false);
  try {
    assert.equal((await denied.call('POST', '/x/connect', {})).status, 401);
    assert.equal((await denied.call('GET', '')).status, 401);
  } finally { await denied.close(); }

  const { call, audit, close } = await startRoutes(connector);
  const seen: string[] = [];
  let realState = '';
  try {
    const started = await call('POST', '/youtube/connect', {});
    assert.equal(started.status, 201);
    const state = new URL(JSON.parse(started.text).authorizeUrl).searchParams.get('state')!;
    realState = state;

    const bad = await call('GET', `/youtube/callback?state=forged-state-value-00000000000&code=AUTH-CODE-123`);
    assert.equal(bad.status, 400);
    assert.match(bad.text, /Connection failed/);
    seen.push(bad.text);

    const good = await call('GET', `/youtube/callback?state=${encodeURIComponent(state)}&code=AUTH-CODE-123`);
    assert.equal(good.status, 200);
    assert.match(good.text, /linked and verified/);
    seen.push(good.text);

    const list = await call('GET', '');
    assert.equal(list.status, 200);
    const accounts = JSON.parse(list.text).accounts as Array<{ platform: string; state: string }>;
    assert.equal(accounts.find((a) => a.platform === 'youtube')?.state, 'connected');
    assert.equal(accounts.length, 6);
    seen.push(list.text);

    const client = await call('PUT', '/linkedin/client', { clientId: 'li-from-route', clientSecret: 'route-secret-value-999' });
    assert.equal(client.status, 200);
    seen.push(client.text);

    const pasted = await call('POST', '/x/complete', { callbackUrl: 'https://127.0.0.1/cb?state=nope-nope-nope-nope-nope&code=AUTH-CODE-123' });
    assert.equal(pasted.status, 400);
    seen.push(pasted.text);

    const telegram = await call('POST', '/telegram/bot-token', { botToken: '123456789:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' });
    assert.equal(telegram.status, 200);
    seen.push(telegram.text);

    const disconnect = await call('POST', '/youtube/disconnect', {});
    assert.equal(JSON.parse(disconnect.text).revoked, 'revoked');
    seen.push(disconnect.text);
    assert.equal((await call('GET', '/unknown')).status, 404);
  } finally { await close(); }

  const everything = seen.join('\n') + JSON.stringify(audit);
  for (const secret of ['ACCESS-', 'REFRESH-', 'AUTH-CODE-123', SECRET, 'route-secret-value-999', 'BBBBBBBBBBBB', 'code_verifier', realState]) {
    assert.equal(everything.includes(secret), false, `leaked ${secret}`);
  }
  assert.deepEqual(audit.map((entry) => entry.type), [
    'SOCIAL_CONNECT_STARTED', 'SOCIAL_CONNECT_REJECTED', 'SOCIAL_ACCOUNT_CONNECTED', 'SOCIAL_CLIENT_CONFIGURED', 'SOCIAL_CONNECT_REJECTED', 'SOCIAL_ACCOUNT_CONNECTED', 'SOCIAL_ACCOUNT_DISCONNECTED',
  ]);
  assert.equal(audit.find((entry) => entry.type === 'SOCIAL_ACCOUNT_CONNECTED')?.deviceId, 'owner-device', 'the callback is attributed to the device that started it');
});

test('hub and catalog: social adapters report verified status; catalog lists only the implemented operations', async () => {
  const { connector } = make({ env: {} });
  const hub = new IntegrationHub();
  for (const adapter of connector.adapters()) hub.register(adapter);
  const list = await hub.list();
  for (const id of ['instagram', 'facebook', 'x', 'linkedin', 'youtube']) {
    assert.equal(list.find((entry) => entry.id === id)?.connection?.state, 'not_configured', id);
    const entry = INTEGRATIONS.find((item) => item.id === id)!;
    assert.equal(entry.status, 'partial');
    assert.ok(entry.operations.length > 0, id);
    assert.ok(entry.operations.every((op) => op.operation.startsWith(`${id}:`)), id);
    assert.ok(entry.limitations.some((text) => /mocked platform APIs only/.test(text)), id);
  }
  assert.equal(list.find((entry) => entry.id === 'telegram')?.connection?.state, 'disconnected');
  assert.equal(INTEGRATIONS.find((item) => item.id === 'telegram')!.linking[0], 'bot-token');
  assert.ok(INTEGRATIONS.find((item) => item.id === 'instagram')!.limitations.some((text) => /personal accounts and personal DMs have no API/.test(text)));
  assert.equal(INTEGRATIONS.find((item) => item.id === 'reddit')!.status, 'planned');
  assert.equal((await hub.execute('x:post', {})).success, false);
  assert.equal((await hub.execute('x:publish_post', { text: 'hello' })).success, false, 'not linked: nothing is sent');
});
