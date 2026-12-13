import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { AuditLogger } from '../src/audit/audit.js';
import { DeviceStatus, Permission, RiskTier, VerificationOutcome } from '../src/core/types.js';
import { INTEGRATIONS } from '../src/integrations/catalog.js';
import { IntegrationHub } from '../src/integrations/hub.js';
import { SOCIAL_OPERATIONS } from '../src/integrations/social/operationCatalog.js';
import { OAUTH_PLATFORMS, type SocialPlatformId } from '../src/integrations/social/platforms.js';
import { SocialConnector } from '../src/integrations/social/socialConnector.js';
import { escapeLinkedInText } from '../src/integrations/social/socialOperations.js';
import { EncryptedJsonFile } from '../src/memory/encryptedJsonFile.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { PolicyGateway } from '../src/policy/gateway.js';
import { TOOL_REGISTRY } from '../src/policy/toolRegistry.js';

/** Social operations against mocked platform APIs (no real network, no real account). TEMPORARY / TEST DATA only. */
const OWNER = 'social-ops-test-owner-token-0123456789abcdef';
const SECRET = 'test-client-secret-value-xyz';
const POST_TEXT = 'TEMPORARY TEST POST body 7f3a';
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const ENV = {
  JARVIS_X_CLIENT_ID: 'x-client-id', JARVIS_X_CLIENT_SECRET: SECRET,
  JARVIS_YOUTUBE_CLIENT_ID: 'yt-client-id', JARVIS_YOUTUBE_CLIENT_SECRET: SECRET,
  JARVIS_LINKEDIN_CLIENT_ID: 'li-client-id', JARVIS_LINKEDIN_CLIENT_SECRET: SECRET,
  JARVIS_INSTAGRAM_CLIENT_ID: 'ig-client-id', JARVIS_INSTAGRAM_CLIENT_SECRET: SECRET,
  JARVIS_FACEBOOK_CLIENT_ID: 'fb-client-id', JARVIS_FACEBOOK_CLIENT_SECRET: SECRET,
};

interface Req { url: URL; method: string; headers: Headers; body: string; bearer: string }
type Handler = (req: Req) => Response | undefined;

/** One fake for every platform API. Handlers are tried in order; token refresh is built in. */
class FakeApis {
  calls: Req[] = [];
  valid = new Set<string>();
  refreshTokens = new Set<string>();
  issued = 0;
  handlers: Handler[] = [];

  fetch: typeof fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    let body = '';
    if (typeof init?.body === 'string') body = init.body;
    else if (init?.body) body = `<stream ${(await new Response(init.body as ReadableStream).arrayBuffer()).byteLength} bytes>`;
    const req: Req = { url, method: init?.method ?? 'GET', headers, body, bearer: headers.get('authorization')?.replace(/^Bearer /, '') ?? '' };
    this.calls.push(req);
    if (/\/(?:oauth2\/token|token|accessToken)$/.test(url.pathname) && req.method === 'POST') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') !== 'refresh_token' || !this.refreshTokens.has(form.get('refresh_token') ?? '')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const access = `ACCESS-R${++this.issued}-tok`;
      this.valid.add(access);
      return Response.json({ access_token: access, expires_in: 3600 });
    }
    if (!this.valid.has(req.bearer)) return Response.json({ error: { code: 190 } }, { status: 401 });
    for (const handler of this.handlers) {
      const response = handler(req);
      if (response) return response;
    }
    return Response.json({ error: 'no fake route' }, { status: 404 });
  }) as typeof fetch;

  on(method: string, pattern: RegExp, reply: (req: Req) => Response): this {
    this.handlers.push((req) => req.method === method && pattern.test(req.url.toString()) ? reply(req) : undefined);
    return this;
  }
}

interface Seed { accessToken: string; refreshToken?: string; scope?: string; expiresAt?: number }

function setup(accounts: Partial<Record<SocialPlatformId, Seed>>, options: { env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-social-ops-'));
  dirs.push(dir);
  const storePath = join(dir, 'social.enc');
  const outboxDir = join(dir, 'outbox');
  mkdirSync(outboxDir);
  writeFileSync(join(outboxDir, 'clip.mp4'), 'TEMPORARY / TEST DATA video bytes');
  writeFileSync(join(outboxDir, 'notes.txt'), 'TEMPORARY / TEST DATA');
  writeFileSync(join(dir, 'outside.mp4'), 'TEMPORARY / TEST DATA');
  const apis = new FakeApis();
  const stored: Record<string, unknown> = {};
  for (const [platform, seed] of Object.entries(accounts)) {
    apis.valid.add(seed!.accessToken);
    if (seed!.refreshToken) apis.refreshTokens.add(seed!.refreshToken);
    stored[platform] = { ...seed, obtainedAt: Date.now() };
  }
  new EncryptedJsonFile(storePath, OWNER, 'JARVIS-SOCIAL-ACCOUNTS-V1').write({ version: 1, clients: {}, accounts: stored });
  const sleeps: number[] = [];
  const connector = new SocialConnector({
    ownerControlToken: OWNER, storePath, env: { ...ENV, ...(options.env ?? {}) }, fetch: apis.fetch, outboxDir,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const adapters = new Map(connector.adapters().map((adapter) => [adapter.id, adapter]));
  const run = (operation: string, parameters: Record<string, unknown> = {}) => adapters.get(operation.split(':')[0]!)!.execute(operation, parameters);
  return { connector, apis, run, sleeps, dir, outboxDir };
}

const YT = 'https://www.googleapis.com/auth/';
const SCOPES: Record<SocialPlatformId, string> = {
  instagram: 'instagram_business_basic,instagram_business_content_publish',
  facebook: '',
  x: 'tweet.read tweet.write users.read offline.access',
  linkedin: 'openid,profile,w_member_social',
  youtube: `${YT}youtube.readonly ${YT}youtube.upload ${YT}youtube.force-ssl`,
};
const seed = (platform: SocialPlatformId, extra: Partial<Seed> = {}): Seed => ({
  accessToken: `ACCESS-${platform}-tok`, ...(platform === 'x' || platform === 'youtube' || platform === 'linkedin' ? { refreshToken: `REFRESH-${platform}-tok` } : {}),
  ...(SCOPES[platform] ? { scope: SCOPES[platform] } : {}), ...extra,
});

/** No token, secret or post body may appear anywhere in a result. */
function assertClean(result: unknown, extra: string[] = []): void {
  const text = JSON.stringify(result);
  for (const secret of ['ACCESS-', 'REFRESH-', SECRET, 'PAGE-TOKEN', ...extra]) assert.equal(text.includes(secret), false, `leaked ${secret}: ${text}`);
}

// ------------------------------------------------------------------ policy, catalog and planner

test('policy: reads are LOW without approval; every publish/upload/delete is HIGH and needs a fresh owner approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-social-policy-'));
  dirs.push(dir);
  const gateway = new PolicyGateway(new AuditLogger(join(dir, 'audit.log')), join(dir, 'grants.json'));
  const owner = { id: 'owner-device', name: 'owner', status: DeviceStatus.ACTIVE, permissions: [Permission.DEVICE_MANAGE] } as never;
  const limited = { id: 'limited-device', name: 'limited', status: DeviceStatus.ACTIVE, permissions: [Permission.SYSTEM_INFO_READ] } as never;
  const planner = new LocalHeuristicPlanner();
  assert.equal(SOCIAL_OPERATIONS.length, 18);
  for (const spec of SOCIAL_OPERATIONS) {
    const rule = TOOL_REGISTRY.get(spec.operation);
    assert.ok(rule, spec.operation);
    assert.equal(rule.requiredPermission, Permission.DEVICE_MANAGE, spec.operation);
    assert.deepEqual(rule.allowedParameters, [...spec.parameters], spec.operation);
    const writes = /publish|upload|delete/.test(spec.operation);
    assert.equal(spec.impact, writes ? 'consequential' : 'read', spec.operation);
    assert.equal(rule.riskTier, writes ? RiskTier.HIGH : RiskTier.LOW, spec.operation);
    assert.equal(rule.requiresApproval, writes, spec.operation);
    const evaluation = gateway.evaluate({ operation: spec.operation, parameters: {} }, owner, `task-${spec.operation}`);
    assert.equal(evaluation.allowed || evaluation.requiresApproval, true, `${spec.operation}: ${evaluation.reason}`);
    assert.equal(evaluation.requiresApproval, writes, spec.operation);
    assert.equal(gateway.evaluate({ operation: spec.operation, parameters: {} }, limited, `task-l-${spec.operation}`).allowed, false, `${spec.operation} needs DEVICE_MANAGE`);
    const entry = INTEGRATIONS.find((item) => item.id === spec.platform)!;
    assert.deepEqual(entry.operations.find((op) => op.operation === spec.operation)?.impact, spec.impact, spec.operation);
    assert.equal(planner.validatePlanSchema({ intent: 'x', operations: [{ operation: spec.operation, parameters: {}, justification: 'test' }], confidence: 1, explanation: 'x' }).valid, true, spec.operation);
  }
  assert.equal(gateway.evaluate({ operation: 'x:publish_post', parameters: { text: 'a', extra: 1 } }, owner, 'task-extra').allowed, false, 'undeclared parameters are refused');
});

test('scopes: defaults widened only for the implemented operations (YouTube delete stays opt-in)', () => {
  assert.deepEqual(OAUTH_PLATFORMS.x.scopes, ['tweet.read', 'tweet.write', 'users.read', 'offline.access']);
  assert.ok(OAUTH_PLATFORMS.linkedin.scopes.includes('w_member_social'));
  assert.ok(OAUTH_PLATFORMS.instagram.scopes.includes('instagram_business_content_publish'));
  assert.ok(OAUTH_PLATFORMS.facebook.scopes.includes('pages_manage_posts'));
  assert.ok(OAUTH_PLATFORMS.youtube.scopes.includes(`${YT}youtube.upload`));
  assert.equal(OAUTH_PLATFORMS.youtube.scopes.some((scope) => /youtube(\.force-ssl)?$/.test(scope)), false, 'no full YouTube scope by default');
});

// ------------------------------------------------------------------ X

function xRoutes(apis: FakeApis) {
  return apis
    .on('GET', /api\.x\.com\/2\/users\/me/, () => Response.json({ data: { id: '42', username: 'owner', name: 'Owner' } }))
    .on('GET', /api\.x\.com\/2\/users\/42\/tweets/, () => Response.json({ data: [{ id: '1001', text: 'older post' }] }))
    .on('POST', /api\.x\.com\/2\/tweets$/, () => Response.json({ data: { id: '1002', text: POST_TEXT } }, { status: 201 }))
    .on('DELETE', /api\.x\.com\/2\/tweets\/1002$/, () => Response.json({ data: { deleted: true } }));
}

test('x: profile, list, publish and delete succeed; the post body is sent but never returned', async () => {
  const { apis, run } = setup({ x: seed('x') });
  xRoutes(apis);
  const profile = await run('x:profile');
  assert.equal(profile.success, true);
  assert.deepEqual((profile.data as { untrustedThirdPartyContent: boolean }).untrustedThirdPartyContent, true);
  const list = await run('x:list_posts', { limit: 5 });
  assert.equal(list.success, true);
  assert.equal(list.evidence['count'], 1);
  const published = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(published.success, true);
  assert.equal((published.data as { postId: string }).postId, '1002');
  assert.equal(JSON.parse(apis.calls.find((call) => call.method === 'POST')!.body).text, POST_TEXT);
  assertClean(published, [POST_TEXT]);
  assertClean(published.evidence, [POST_TEXT]);
  const deleted = await run('x:delete_post', { postId: '1002' });
  assert.equal(deleted.success, true);
  assert.equal((await run('x:delete_post', { postId: '../1002' })).success, false, 'ids are validated');
  assert.equal((await run('x:publish_post', { text: '' })).success, false);
});

test('x: 401 triggers one refresh and a retry with the new token', async () => {
  const { apis, run } = setup({ x: seed('x', { accessToken: 'ACCESS-stale-tok' }) });
  apis.valid.delete('ACCESS-stale-tok');
  xRoutes(apis);
  const result = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(result.success, true, result.error);
  const posts = apis.calls.filter((call) => call.url.pathname === '/2/tweets');
  assert.equal(posts.length, 2);
  assert.equal(posts[0]!.bearer, 'ACCESS-stale-tok');
  assert.match(posts[1]!.bearer, /^ACCESS-R\d+-tok$/);
  assert.ok(apis.calls.some((call) => call.url.pathname === '/2/oauth2/token'));
});

test('x: a rejected refresh asks the owner to connect again (nothing posted)', async () => {
  const { apis, run } = setup({ x: seed('x', { accessToken: 'ACCESS-stale-tok', refreshToken: 'REFRESH-revoked-tok' }) });
  apis.valid.delete('ACCESS-stale-tok');
  apis.refreshTokens.clear();
  xRoutes(apis);
  const result = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(result.success, false);
  assert.equal(result.evidence['errorType'], 'auth');
  assert.match(result.error!, /connect again/);
  assertClean(result, [POST_TEXT]);
});

test('x: 429 reports when to retry; the Free tier refusing reads is explained as an API tier limit', async () => {
  const { apis, run } = setup({ x: seed('x') });
  const reset = Math.ceil(Date.now() / 1000) + 600;
  apis.on('POST', /\/2\/tweets$/, () => Response.json({ title: 'Too Many Requests' }, { status: 429, headers: { 'x-rate-limit-reset': String(reset) } }));
  apis.on('GET', /\/2\/users\/me/, () => Response.json({ data: { id: '42' } }));
  apis.on('GET', /\/2\/users\/42\/tweets/, () => Response.json({ title: 'Client Forbidden', reason: 'client-not-enrolled', type: 'https://api.twitter.com/2/problems/client-forbidden', detail: 'secret detail text' }, { status: 403 }));
  const limited = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(limited.success, false);
  assert.equal(limited.evidence['errorType'], 'rate_limited');
  assert.match(limited.error!, /about 10 minute/);
  assert.equal(limited.outcome, VerificationOutcome.VERIFIED_FAILURE);
  const tier = await run('x:list_posts');
  assert.equal(tier.evidence['errorType'], 'tier');
  assert.match(tier.error!, /paid X API tier/);
  assert.equal(tier.error!.includes('secret detail text'), false, 'platform error text is not copied');
});

test('x: a missing granted scope is refused before any request is sent', async () => {
  const { apis, run } = setup({ x: seed('x', { scope: 'tweet.read users.read offline.access' }) });
  xRoutes(apis);
  const result = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(result.success, false);
  assert.equal(result.evidence['errorType'], 'scope');
  assert.match(result.error!, /tweet\.write/);
  assert.match(result.error!, /Connect X \(Twitter\) again/);
  assert.equal(apis.calls.length, 0);
});

test('x: a network failure while publishing is UNCERTAIN, not a failure', async () => {
  const { apis, run } = setup({ x: seed('x') });
  apis.handlers.push((req) => { if (req.method === 'POST') throw new TypeError('socket hang up'); return undefined; });
  const result = await run('x:publish_post', { text: POST_TEXT });
  assert.equal(result.outcome, VerificationOutcome.UNCERTAIN);
  assert.equal(result.evidence['errorType'], 'uncertain');
});

// ------------------------------------------------------------------ LinkedIn

test('linkedin: profile, publish (escaped little-text, versioned headers) and delete; 401 refresh; 403 scope', async () => {
  const { apis, run } = setup({ linkedin: seed('linkedin', { accessToken: 'ACCESS-old-li-tok' }) });
  apis.valid.delete('ACCESS-old-li-tok');
  apis.on('GET', /\/v2\/userinfo$/, () => Response.json({ sub: 'abc123', name: 'Owner Name' }))
    .on('POST', /\/rest\/posts$/, () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:7000' } }))
    .on('DELETE', /\/rest\/posts\/urn%3Ali%3Ashare%3A7000$/, () => new Response(null, { status: 204 }));
  assert.equal((await run('linkedin:profile')).success, true);
  const published = await run('linkedin:publish_post', { text: 'Hello (world) #jarvis' });
  assert.equal(published.success, true, published.error);
  assert.equal((published.data as { postUrn: string }).postUrn, 'urn:li:share:7000');
  const post = apis.calls.find((call) => call.method === 'POST' && call.url.pathname === '/rest/posts')!;
  const sent = JSON.parse(post.body);
  assert.equal(sent.author, 'urn:li:person:abc123');
  assert.equal(sent.commentary, 'Hello \\(world\\) \\#jarvis');
  assert.match(post.headers.get('linkedin-version') ?? '', /^\d{6}$/);
  assert.equal(post.headers.get('x-restli-protocol-version'), '2.0.0');
  assert.equal((await run('linkedin:delete_post', { postUrn: 'urn:li:share:7000' })).success, true);
  assert.equal((await run('linkedin:delete_post', { postUrn: 'urn:li:person:1' })).success, false);
  assert.equal(escapeLinkedInText('a_b*c'), 'a\\_b\\*c');

  const denied = setup({ linkedin: seed('linkedin', { scope: undefined }) });
  denied.apis.on('GET', /\/v2\/userinfo$/, () => Response.json({ sub: 'abc123' })).on('POST', /\/rest\/posts$/, () => Response.json({ status: 403, code: 'ACCESS_DENIED' }, { status: 403 }));
  const refused = await denied.run('linkedin:publish_post', { text: POST_TEXT });
  assert.equal(refused.evidence['errorType'], 'scope');
  assert.match(refused.error!, /w_member_social/);
});

test('linkedin: 429 is a clear rate-limit error', async () => {
  const { apis, run } = setup({ linkedin: seed('linkedin') });
  apis.on('GET', /\/v2\/userinfo$/, () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }));
  const result = await run('linkedin:profile');
  assert.equal(result.evidence['errorType'], 'rate_limited');
  assert.equal(result.evidence['retryAfterSeconds'], 120);
  assert.match(result.error!, /about 2 minute/);
});

// ------------------------------------------------------------------ Facebook Pages

function facebookRoutes(apis: FakeApis) {
  apis.valid.add('PAGE-TOKEN-1');
  return apis
    .on('GET', /graph\.facebook\.com\/v[\d.]+\/me\?fields=id,name$/, () => Response.json({ id: '10', name: 'Owner' }))
    .on('GET', /\/me\/accounts\?fields=id,name,access_token/, () => Response.json({ data: [{ id: '555', name: 'My Page', access_token: 'PAGE-TOKEN-1' }] }))
    .on('GET', /\/me\/accounts\?fields=id,name&/, () => Response.json({ data: [{ id: '555', name: 'My Page' }] }))
    .on('GET', /\/555\/posts\?/, (req) => req.bearer === 'PAGE-TOKEN-1' ? Response.json({ data: [{ id: '555_1', message: 'hi' }] }) : new Response('{}', { status: 400 }))
    .on('POST', /\/555\/feed$/, (req) => req.bearer === 'PAGE-TOKEN-1' ? Response.json({ id: '555_2' }) : new Response('{}', { status: 400 }))
    .on('DELETE', /\/555_2$/, (req) => req.bearer === 'PAGE-TOKEN-1' ? Response.json({ success: true }) : new Response('{}', { status: 400 }));
}

test('facebook: profile lists Pages; page posts use a per-call Page token that is never returned', async () => {
  const { apis, run } = setup({ facebook: seed('facebook') });
  facebookRoutes(apis);
  const profile = await run('facebook:profile');
  assert.equal(profile.success, true);
  assert.equal(profile.evidence['pages'], 1);
  const list = await run('facebook:list_page_posts', {});
  assert.equal(list.success, true, list.error);
  const published = await run('facebook:publish_page_post', { pageId: '555', text: POST_TEXT });
  assert.equal(published.success, true, published.error);
  assert.equal(new URLSearchParams(apis.calls.find((call) => call.url.pathname.endsWith('/555/feed'))!.body).get('message'), POST_TEXT);
  assertClean(published, [POST_TEXT]);
  assertClean(list);
  assert.equal((await run('facebook:delete_page_post', { postId: '555_2' })).success, true);
  const otherPage = await run('facebook:publish_page_post', { pageId: '999', text: POST_TEXT });
  assert.equal(otherPage.evidence['errorType'], 'invalid');
});

test('facebook: Graph error 190 is a sign-in error; code 4 is a rate limit; code 200 a missing permission', async () => {
  for (const [code, kind] of [[190, 'auth'], [4, 'rate_limited'], [200, 'scope']] as const) {
    const { apis, run } = setup({ facebook: seed('facebook') });
    apis.on('GET', /\/me\?fields=id,name$/, () => Response.json({ error: { code, message: 'graph says no' } }, { status: 400 }));
    const result = await run('facebook:profile');
    assert.equal(result.evidence['errorType'], kind, String(code));
    assert.equal(result.error!.includes('graph says no'), false);
  }
});

// ------------------------------------------------------------------ Instagram

test('instagram: profile, list and publish (container, processing wait, publish); deleting is not offered', async () => {
  const { apis, run, sleeps } = setup({ instagram: seed('instagram') });
  let polls = 0;
  apis.on('GET', /graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id$/, () => Response.json({ user_id: '17841' }))
    .on('GET', /graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id,username/, () => Response.json({ user_id: '17841', username: 'owner', account_type: 'BUSINESS' }))
    .on('GET', /\/me\/media\?/, () => Response.json({ data: [{ id: '1', caption: 'c', media_type: 'IMAGE' }] }))
    .on('POST', /\/17841\/media$/, () => Response.json({ id: '900' }))
    .on('GET', /\/900\?fields=status_code$/, () => Response.json({ status_code: ++polls < 3 ? 'IN_PROGRESS' : 'FINISHED' }))
    .on('POST', /\/17841\/media_publish$/, () => Response.json({ id: '1800' }));
  assert.equal((await run('instagram:profile')).success, true);
  assert.equal((await run('instagram:list_media', { limit: 3 })).evidence['count'], 1);
  const published = await run('instagram:publish_media', { mediaUrl: 'https://cdn.example.com/a.jpg', caption: POST_TEXT });
  assert.equal(published.success, true, published.error);
  assert.equal((published.data as { mediaId: string }).mediaId, '1800');
  assert.equal(sleeps.length, 2);
  const created = new URLSearchParams(apis.calls.find((call) => call.url.pathname.endsWith('/17841/media'))!.body);
  assert.equal(created.get('image_url'), 'https://cdn.example.com/a.jpg');
  assertClean(published, [POST_TEXT]);
  for (const url of ['http://cdn.example.com/a.jpg', 'https://127.0.0.1/a.jpg', 'https://localhost/a.jpg', 'file:///C:/a.jpg']) {
    assert.equal((await run('instagram:publish_media', { mediaUrl: url })).evidence['errorType'], 'invalid', url);
  }
  assert.equal(TOOL_REGISTRY.has('instagram:delete_media'), false);
});

test('instagram: a failed processing step publishes nothing; a 429 is a rate-limit error', async () => {
  const { apis, run } = setup({ instagram: seed('instagram') });
  apis.on('GET', /\/me\?fields=user_id$/, () => Response.json({ user_id: '17841' }))
    .on('POST', /\/17841\/media$/, () => Response.json({ id: '900' }))
    .on('GET', /\/900\?fields=status_code$/, () => Response.json({ status_code: 'ERROR' }))
    .on('GET', /\/me\/media\?/, () => new Response('{}', { status: 429 }));
  const result = await run('instagram:publish_media', { mediaUrl: 'https://cdn.example.com/a.mp4', mediaType: 'REELS' });
  assert.equal(result.success, false);
  assert.equal(result.outcome, VerificationOutcome.VERIFIED_FAILURE);
  assert.equal(apis.calls.some((call) => call.url.pathname.endsWith('/media_publish')), false);
  assert.equal((await run('instagram:list_media')).evidence['errorType'], 'rate_limited');
});

// ------------------------------------------------------------------ YouTube

function youtubeRoutes(apis: FakeApis) {
  return apis
    .on('GET', /\/youtube\/v3\/channels\?part=snippet,statistics/, () => Response.json({ items: [{ id: 'UC1', snippet: { title: 'Channel' }, statistics: { videoCount: '3' } }] }))
    .on('GET', /\/youtube\/v3\/channels\?part=contentDetails/, () => Response.json({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] }))
    .on('GET', /\/youtube\/v3\/playlistItems\?/, () => Response.json({ items: [{ snippet: { title: 'v' }, contentDetails: { videoId: 'abcdefghijk' } }] }))
    .on('POST', /\/upload\/youtube\/v3\/videos\?uploadType=resumable/, () => new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=XYZ' } }))
    .on('PUT', /upload_id=XYZ/, () => Response.json({ id: 'abcdefghijk', status: { uploadStatus: 'uploaded', privacyStatus: 'private' } }))
    .on('DELETE', /\/youtube\/v3\/videos\?id=abcdefghijk$/, () => new Response(null, { status: 204 }));
}

test('youtube: profile, list, upload from the outbox (private by default) and delete with the opt-in scope', async () => {
  const { apis, run } = setup({ youtube: seed('youtube') });
  youtubeRoutes(apis);
  assert.equal((await run('youtube:profile')).success, true);
  assert.equal((await run('youtube:list_videos', { limit: 5 })).evidence['count'], 1);
  const uploaded = await run('youtube:upload_video', { file: 'clip.mp4', title: 'Test title', description: POST_TEXT });
  assert.equal(uploaded.success, true, uploaded.error);
  assert.equal((uploaded.data as { privacyStatus: string }).privacyStatus, 'private');
  const session = apis.calls.find((call) => call.method === 'POST' && call.url.pathname.includes('/upload/'))!;
  assert.equal(JSON.parse(session.body).status.privacyStatus, 'private');
  assert.equal(session.headers.get('x-upload-content-type'), 'video/mp4');
  const put = apis.calls.find((call) => call.method === 'PUT')!;
  assert.match(put.body, /<stream 33 bytes>/);
  assert.equal(put.bearer, 'ACCESS-youtube-tok');
  assertClean(uploaded, [POST_TEXT]);
  assert.equal((await run('youtube:delete_video', { videoId: 'abcdefghijk' })).success, true);
});

test('youtube: the outbox confines uploads (no traversal, other folders or non-video files)', async () => {
  const { apis, run } = setup({ youtube: seed('youtube') });
  youtubeRoutes(apis);
  for (const file of ['../outside.mp4', '..\\outside.mp4', 'notes.txt', 'missing.mp4', 'C:\\Windows\\a.mp4', ' clip.mp4']) {
    const result = await run('youtube:upload_video', { file, title: 'x' });
    assert.equal(result.evidence['errorType'], 'invalid', file);
  }
  assert.equal((await run('youtube:upload_video', { file: 'clip.mp4', title: 'bad <title>' })).evidence['errorType'], 'invalid');
  assert.equal((await run('youtube:upload_video', { file: 'clip.mp4', title: 't', privacyStatus: 'everyone' })).evidence['errorType'], 'invalid');
  assert.equal(apis.calls.length, 0, 'nothing reaches YouTube for a refused file');
});

test('youtube: delete needs youtube.force-ssl, which the default sign-in does not grant', async () => {
  const { apis, run } = setup({ youtube: seed('youtube', { scope: `${YT}youtube.readonly ${YT}youtube.upload` }) });
  youtubeRoutes(apis);
  const result = await run('youtube:delete_video', { videoId: 'abcdefghijk' });
  assert.equal(result.evidence['errorType'], 'scope');
  assert.match(result.error!, /JARVIS_YOUTUBE_SCOPES/);
  assert.equal(apis.calls.length, 0);
});

test('youtube: 401 refreshes and retries; quota exhaustion and insufficient scope are classified', async () => {
  const stale = setup({ youtube: seed('youtube', { accessToken: 'ACCESS-old-yt-tok' }) });
  stale.apis.valid.delete('ACCESS-old-yt-tok');
  youtubeRoutes(stale.apis);
  const profile = await stale.run('youtube:profile');
  assert.equal(profile.success, true, profile.error);
  assert.ok(stale.apis.calls.some((call) => call.url.hostname === 'oauth2.googleapis.com'));

  const quota = setup({ youtube: seed('youtube') });
  quota.apis.on('GET', /channels/, () => Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 }));
  const q = await quota.run('youtube:profile');
  assert.equal(q.evidence['errorType'], 'rate_limited');
  assert.match(q.error!, /quota/);

  const scope = setup({ youtube: seed('youtube', { scope: undefined }) });
  scope.apis.on('GET', /channels/, () => Response.json({ error: { errors: [{ reason: 'insufficientPermissions' }] } }, { status: 403 }));
  assert.equal((await scope.run('youtube:list_videos')).evidence['errorType'], 'scope');
});

// ------------------------------------------------------------------ not connected, hub routing

test('not linked: every operation fails without a request; the hub routes operations to the right adapter', async () => {
  const { connector, apis } = setup({});
  const hub = new IntegrationHub();
  for (const adapter of connector.adapters()) hub.register(adapter);
  for (const op of ['x:profile', 'instagram:list_media', 'facebook:profile', 'linkedin:profile', 'youtube:list_videos']) {
    const result = await hub.execute(op, {});
    assert.equal(result.evidence['errorType'], 'not_connected', op);
    assert.match(result.error!, /not linked/);
  }
  for (const spec of SOCIAL_OPERATIONS) {
    const result = await hub.execute(spec.operation, {});
    assert.equal(result.success, false, spec.operation);
    // Operations with required parameters refuse the empty input first; either way nothing is sent.
    assert.ok(['not_connected', 'invalid'].includes(String(result.evidence['errorType'])), spec.operation);
  }
  assert.equal(apis.calls.length, 0);
  const wrong = await connector.adapters().find((adapter) => adapter.id === 'x')!.execute('linkedin:profile', {});
  assert.equal(wrong.evidence['errorType'], 'unsupported');
  assert.equal((await connector.adapters().find((adapter) => adapter.id === 'telegram')!.execute('telegram:send', {})).success, false);
});

// ------------------------------------------------------------------ HUD panel wiring

/** Minimal DOM: enough for hud-panels.js to build the social panel and for clicks to run. */
class FakeNode {
  children: FakeNode[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: unknown) => unknown>>();
  dataset: Record<string, string> = {};
  className = '';
  value = '';
  hidden = false;
  parent: FakeNode | null = null;
  private ownText = '';
  constructor(readonly tagName: string, text = '') { this.ownText = text; }
  get id() { return this.attributes.get('id') ?? ''; }
  get textContent(): string { return this.ownText + this.children.map((child) => child.textContent).join(''); }
  set textContent(value: string) { this.children = []; this.ownText = value; }
  get firstChild() { return this.children[0] ?? null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); if (name.startsWith('data-')) this.dataset[name.slice(5)] = value; }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: (event: unknown) => unknown) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  appendChild(child: FakeNode) { child.parent = this; this.children.push(child); return child; }
  append(...nodes: FakeNode[]) { for (const node of nodes) if (node) this.appendChild(node); }
  removeChild(child: FakeNode) { this.children = this.children.filter((item) => item !== child); return child; }
  replaceChildren(...nodes: FakeNode[]) { this.children = []; this.ownText = ''; this.append(...nodes.filter(Boolean)); }
  focus() { focused.node = this; }
  async click() { for (const listener of this.listeners.get('click') ?? []) await listener({}); }
  all(): FakeNode[] { return [this, ...this.children.flatMap((child) => child.all())]; }
  find(predicate: (node: FakeNode) => boolean): FakeNode | undefined { return this.all().find(predicate); }
}
const focused: { node: FakeNode | null } = { node: null };

test('HUD panel: social tab renders status per platform and wires connect, device code, bot token, disconnect and refresh', async () => {
  const source = readFileSync(join(process.cwd(), 'src', 'companion', 'hud-panels.js'), 'utf8');
  assert.match(readFileSync(join(process.cwd(), 'src', 'companion', 'hud.html'), 'utf8'), /hud-panels\.js/);
  assert.match(readFileSync(join(process.cwd(), 'src', 'companion', 'hud-panels.css'), 'utf8'), /\.op-user-code/);
  const requests: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const opened: Array<{ url: string; target: string; features: string }> = [];
  const timers: Array<() => unknown> = [];
  const accounts = [
    { platform: 'instagram', state: 'not_configured', detail: 'Supply JARVIS_INSTAGRAM_CLIENT_ID', redirectUri: 'http://127.0.0.1:3000/api/integrations/social/instagram/callback', checkedAt: 1 },
    { platform: 'facebook', state: 'disconnected', detail: 'not linked', redirectUri: 'http://127.0.0.1:3000/cb', checkedAt: 1 },
    { platform: 'x', state: 'connected', detail: 'Verified with X.', checkedAt: 1 },
    { platform: 'linkedin', state: 'error', detail: 'expired', checkedAt: 1 },
    { platform: 'youtube', state: 'disconnected', detail: 'not linked', checkedAt: 1 },
    { platform: 'telegram', state: 'disconnected', detail: 'No bot', checkedAt: 1 },
  ];
  const replies: Record<string, unknown> = {
    'GET /api/integrations/social': { accounts },
    'GET /api/integrations/social?fresh=1': { accounts },
    'GET /api/security/totp/status': { status: 'ENABLED' },
    'POST /api/integrations/social/facebook/connect': { authorizeUrl: 'https://www.facebook.com/v23.0/dialog/oauth?state=s', redirectUri: 'r', expiresAt: Date.now() + 60_000 },
    'POST /api/integrations/social/facebook/complete': { connected: true, detail: 'Facebook is linked and verified.' },
    'POST /api/integrations/social/youtube/device/start': { handle: 'h1', userCode: 'ABCD-EFGH', verificationUrl: 'https://www.google.com/device', expiresAt: Date.now() + 60_000, intervalSeconds: 5 },
    'POST /api/integrations/social/youtube/device/poll': { status: 'connected' },
    'POST /api/integrations/social/telegram/bot-token': { connected: true, botUsername: 'jarvis_bot' },
    'POST /api/integrations/social/x/disconnect': { removed: true, revoked: 'revoked' },
  };
  const root = new FakeNode('section');
  root.setAttribute('id', 'hud-owner-panels');
  const window: Record<string, unknown> = {
    JarvisDeviceCrypto: {
      signedFetch: async (path: string, init: { method?: string; body?: Record<string, unknown> }) => {
        const method = init.method ?? 'GET';
        requests.push({ path, method, ...(init.body ? { body: init.body } : {}) });
        const reply = replies[`${method} ${path}`];
        return { ok: Boolean(reply), status: reply ? 200 : 404, json: async () => reply ?? { error: 'not found' } };
      },
    },
    open: (url: string, target: string, features: string) => { opened.push({ url, target, features }); return null; },
    confirm: () => { throw new Error('the panel uses its own confirm step, not window.confirm'); },
  };
  const document = {
    readyState: 'complete',
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => new FakeNode('#text', text),
    getElementById: (id: string) => (id === 'hud-owner-panels' ? root : null),
    addEventListener: () => undefined,
  };
  runInNewContext(source, { window, document, console, URL, Blob: class {}, setTimeout: (fn: () => unknown) => { timers.push(fn); return 0; }, Date, Promise, Number, String, Object, Array, Boolean, Error, Math, Map, Set, JSON });

  const panels = (window['JarvisOwnerPanels'] as { panels: Record<string, (body: FakeNode, options?: unknown) => Promise<void>> }).panels;
  assert.equal(typeof panels['social'], 'function');
  const tab = root.find((node) => node.id === 'op-tab-social');
  assert.ok(tab, 'Social accounts tab exists');
  assert.equal(tab.getAttribute('role'), 'tab');

  const body = new FakeNode('div');
  await panels['social']!(body);
  const byId = (id: string) => body.find((node) => node.id === id);
  const labelFor = (id: string) => body.find((node) => node.tagName === 'label' && node.getAttribute('for') === id);
  // Status per platform, honest labels.
  for (const account of accounts) {
    const item = body.find((node) => node.dataset['platform'] === account.platform)!;
    assert.ok(item, account.platform);
    assert.equal(item.find((node) => node.dataset['state'] !== undefined)?.dataset['state'], account.state);
  }
  assert.equal(byId('social-instagram-connect'), undefined, 'not configured: no connect button');
  assert.ok(body.textContent.includes('instagram/callback'), 'redirect URI to register is shown');
  // Step-up field is labelled.
  assert.ok(byId('social-totp') && labelFor('social-totp'));

  // Connect: opens the platform page in a new tab without opener, offers the paste-back fallback.
  byId('social-totp')!.value = '123456';
  await byId('social-facebook-connect')!.click();
  assert.equal(JSON.stringify(requests.at(-1)), JSON.stringify({ path: '/api/integrations/social/facebook/connect', method: 'POST', body: { totpCode: '123456' } }));
  assert.equal(byId('social-totp')!.value, '', 'the single-use code is cleared');
  assert.equal(opened[0]!.target, '_blank');
  assert.match(opened[0]!.features, /noopener/);
  const paste = byId('social-facebook-paste')!;
  assert.ok(labelFor('social-facebook-paste'));
  assert.equal(focused.node, paste, 'focus moves to the paste field');
  const pasted = 'https://127.0.0.1:3000/api/integrations/social/facebook/callback?state=s&code=c';
  paste.value = pasted;
  await byId('social-facebook-finish')!.click();
  assert.equal(requests.find((r) => r.path.endsWith('/facebook/complete'))?.body?.['callbackUrl'], pasted);
  assert.equal(requests.find((r) => r.path.endsWith('/facebook/complete'))?.body?.['totpCode'], undefined, 'finishing a sign-in needs no new code');

  // YouTube device code: shows the code and URL, then polls (on a fresh render; the finish above redraws).
  await new Promise((resolve) => setImmediate(resolve));
  const bodyYt = new FakeNode('div');
  await panels['social']!(bodyYt);
  await bodyYt.find((node) => node.id === 'social-youtube-device')!.click();
  assert.equal(bodyYt.find((node) => node.id === 'social-youtube-user-code')?.textContent, 'ABCD-EFGH');
  assert.ok(bodyYt.textContent.includes('https://www.google.com/device'));
  await timers.shift()!();
  assert.ok(requests.some((r) => r.path.endsWith('/youtube/device/poll') && r.body?.['handle'] === 'h1'));

  // Telegram bot token: password input with a label.
  const body2 = new FakeNode('div');
  await panels['social']!(body2);
  const token = body2.find((node) => node.id === 'social-telegram-token')!;
  assert.equal(token.getAttribute('type'), 'password');
  assert.ok(body2.find((node) => node.tagName === 'label' && node.getAttribute('for') === 'social-telegram-token'));
  token.value = '123:abc';
  await body2.find((node) => node.id === 'social-telegram-connect')!.click();
  assert.equal(requests.find((r) => r.path.endsWith('/telegram/bot-token'))?.body?.['botToken'], '123:abc');
  assert.equal(token.value, '', 'the bot token is cleared from the page');

  // Disconnect needs a confirm step; Cancel returns focus.
  const body3 = new FakeNode('div');
  await panels['social']!(body3);
  const before = requests.length;
  await body3.find((node) => node.id === 'social-x-disconnect')!.click();
  assert.equal(requests.length, before, 'first click only asks for confirmation');
  const confirm = body3.find((node) => node.id === 'social-x-confirm')!;
  assert.equal(focused.node, confirm);
  await body3.find((node) => node.id === 'social-x-cancel')!.click();
  assert.equal(body3.find((node) => node.id === 'social-x-confirm'), undefined);
  await body3.find((node) => node.id === 'social-x-disconnect')!.click();
  await body3.find((node) => node.id === 'social-x-confirm')!.click();
  assert.ok(requests.some((r) => r.path === '/api/integrations/social/x/disconnect' && r.method === 'POST'));
  assert.ok(body3.find((node) => node.id === 'social-linkedin-disconnect'), 'an errored account can be disconnected');
  assert.equal(body3.find((node) => node.id === 'social-facebook-disconnect'), undefined, 'nothing to disconnect when not linked');

  // Refresh asks for verified (fresh) status.
  await body3.find((node) => node.id === 'social-refresh')!.click();
  assert.ok(requests.some((r) => r.path === '/api/integrations/social?fresh=1'));
  assert.ok(!/innerHTML/.test(source.slice(source.indexOf('Social accounts: connect'))), 'no innerHTML in the social panel');
});
