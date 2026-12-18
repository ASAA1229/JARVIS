/**
 * Social platform operations over the official APIs, run only after the PolicyGateway authorized them (publish and
 * delete additionally need a fresh owner approval bound to the exact parameters).
 *
 * Rules:
 *  - only the stored OAuth token of the linked account is used; a 401 gets one refresh-and-retry (connector);
 *  - results and evidence never contain tokens, and never echo the text of a post being published; post text read
 *    back from a platform is returned to the owner marked as untrusted content and is never audited;
 *  - platform error bodies are not copied into messages: they are classified (sign-in, scope, rate limit, API
 *    tier, rejected, unreachable) into plain explanations;
 *  - a publish or delete whose outcome is unknown (network failure or 5xx after sending) is UNCERTAIN, never
 *    reported as failed or done.
 */
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { VerificationOutcome, type ExecutionResult, type FailureKind } from '../../core/types.js';
import { META_GRAPH_VERSION, OAUTH_PLATFORMS } from './platforms.js';
import { socialOperation, type SocialOperationSpec } from './operationCatalog.js';
import { SocialAuthError, SocialConnectError, type ApiResult, type SocialAccountId, type SocialConnector } from './socialConnector.js';

type ErrorKind = 'invalid' | 'unsupported' | 'not_connected' | 'auth' | 'scope' | 'rate_limited' | 'tier' | 'rejected' | 'unreachable' | 'uncertain';

class OpError extends Error {
  constructor(message: string, readonly kind: ErrorKind, readonly extra: Record<string, unknown> = {}) { super(message); this.name = 'OpError'; }
}

const IG = `https://graph.instagram.com/${META_GRAPH_VERSION}`;
const FB = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const XAPI = 'https://api.x.com/2';
const LI = 'https://api.linkedin.com';
const YTAPI = 'https://www.googleapis.com/youtube/v3';
const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
// Latest active LinkedIn Marketing API version (learn.microsoft.com/linkedin/marketing/versioning, checked 2026-12-13).
const DEFAULT_LINKEDIN_VERSION = '202611';
const MAX_READ_TEXT = 2000;
const OUTBOX_FILE = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}$/;
const VIDEO_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv', '.3gp': 'video/3gpp', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
};
const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;

// ------------------------------------------------------------------ parameter helpers

function limitParam(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new OpError(`limit must be a whole number from 1 to ${max}.`, 'invalid');
  return Math.min(Math.max(n, min), max);
}

/** Post text: required, 1..max characters (code points), no NUL/control characters except newlines and tabs. */
function textParam(value: unknown, name: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new OpError(`${name} is required.`, 'invalid');
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim()) throw new OpError(`${name} must be non-empty text.`, 'invalid');
  if ([...value].length > max) throw new OpError(`${name} is longer than ${max} characters.`, 'invalid');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new OpError(`${name} contains control characters.`, 'invalid');
  return value;
}

function idParam(value: unknown, name: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new OpError(`${name} is missing or not a valid id.`, 'invalid');
  return value;
}

/** Instagram fetches media itself, so it must be a public HTTPS URL on a named host (no IP literals, no loopback). */
function publicMediaUrl(value: unknown): string {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new OpError('mediaUrl must be a public https:// URL.', 'invalid'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || String(value).length > 2048 || !host.includes('.')
    || /^[\d.]+$/.test(host) || host.startsWith('[') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new OpError('mediaUrl must be a public https:// URL that Instagram can download.', 'invalid');
  }
  return url.toString();
}

const clip = (value: unknown): unknown => typeof value === 'string' && value.length > MAX_READ_TEXT ? value.slice(0, MAX_READ_TEXT) + '…' : value;
const untrusted = (items: unknown) => ({ untrustedThirdPartyContent: true, items });
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asArray = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(asRecord) : [];
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const form = (data: Record<string, string>) => ({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
const json = (data: unknown, headers: Record<string, string> = {}) => ({ headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });

/** LinkedIn "little text" format: reserved characters must be backslash-escaped or the post is cut short. */
export function escapeLinkedInText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
}

// ------------------------------------------------------------------ error classification

function retryAfterSeconds(headers: Headers, now: number): number | undefined {
  const after = Number(headers.get('retry-after'));
  if (Number.isFinite(after) && after > 0) return Math.ceil(after);
  const reset = Number(headers.get('x-rate-limit-reset') ?? headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) return Math.max(1, Math.ceil(reset - now / 1000));
  return undefined;
}

function rateLimited(name: string, seconds: number | undefined, what = 'rate-limited this request'): OpError {
  const wait = seconds ? ` Try again in about ${Math.max(1, Math.round(seconds / 60))} minute(s).` : ' Try again later.';
  return new OpError(`${name} ${what}.${wait}`, 'rate_limited', seconds ? { retryAfterSeconds: seconds } : {});
}

/** Turns a non-success platform answer into a plain explanation without copying the platform's error text. */
function classify(spec: SocialOperationSpec, result: ApiResult): OpError {
  const { platform } = spec;
  const name = OAUTH_PLATFORMS[platform].name;
  const status = result.status;
  const body = asRecord(result.body);
  const extra = { httpStatus: status };
  if (platform === 'instagram' || platform === 'facebook') {
    const code = Number(asRecord(body['error'])['code']);
    if (code === 190 || status === 401) return new OpError(`${name} rejected the stored sign-in (expired or revoked); connect again.`, 'auth', extra);
    if ([4, 17, 32, 613].includes(code) || (code >= 80001 && code <= 80014) || status === 429) return rateLimited(name, retryAfterSeconds(result.headers, Date.now()));
    if (code === 10 || (code >= 200 && code <= 299)) return new OpError(`${name} refused: the app lacks a permission this needs (${spec.scopes.join(' or ')}; Meta App Review may be required). Connect again after granting it.`, 'scope', extra);
  }
  if (platform === 'youtube') {
    const error = asRecord(body['error']);
    const reason = str(asRecord(asArray(error['errors'])[0])['reason']) ?? str(error['status']) ?? '';
    if (/quotaExceeded|dailyLimitExceeded|uploadLimitExceeded/.test(reason)) return new OpError('The YouTube Data API daily quota (or upload limit) for this Google project is used up. It resets at midnight Pacific time.', 'rate_limited', extra);
    if (/rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/.test(reason)) return rateLimited(name, retryAfterSeconds(result.headers, Date.now()));
    if (/insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(reason)) return scopeMissing(spec, 'refused: the sign-in lacks the scope');
  }
  if (platform === 'x') {
    const reason = str(body['reason']) ?? '';
    const type = str(body['type']) ?? '';
    if (status === 402 || reason === 'client-not-enrolled' || /client-forbidden/.test(type)) {
      return new OpError('X refused this for the app\'s API access level: the Free tier allows posting, deleting and reading your own profile only; reading posts needs a paid X API tier, which needs the owner\'s explicit payment authorization.', 'tier', extra);
    }
  }
  if (status === 429) return rateLimited(name, retryAfterSeconds(result.headers, Date.now()));
  if (status === 401) return new OpError(`${name} rejected the stored sign-in (expired or revoked); connect again.`, 'auth', extra);
  if (status === 403) return new OpError(`${name} refused the request: the app's permissions, scopes or product access do not cover it (${spec.scopes.join(' or ')}).`, 'scope', extra);
  if (status === 404) return new OpError(`${name} did not find that item (it may already be deleted or belong to another account).`, 'rejected', extra);
  if (status >= 500) return new OpError(`${name} answered with a server error (HTTP ${status}).`, spec.impact === 'consequential' ? 'uncertain' : 'unreachable', extra);
  return new OpError(`${name} rejected the request (HTTP ${status}).`, 'rejected', extra);
}

function scopeMissing(spec: SocialOperationSpec, lead = 'has not granted'): OpError {
  const config = OAUTH_PLATFORMS[spec.platform];
  const inDefaults = spec.scopes.some((scope) => config.scopes.includes(scope));
  const how = inDefaults
    ? `Connect ${config.name} again to grant it (the default scopes include it).`
    : `Add ${spec.scopes[spec.scopes.length - 1]} to ${config.envPrefix}_SCOPES and connect again.`;
  return new OpError(`${config.name} ${lead} ${spec.scopes.join(' or ')} needed for ${spec.operation}. ${how}`, 'scope');
}

// ------------------------------------------------------------------ calls

class Call {
  constructor(readonly connector: SocialConnector, readonly spec: SocialOperationSpec) {}

  /** Request; returns the result when its status is expected, otherwise throws the classified error. */
  async api(url: string, init: () => RequestInit = () => ({ method: 'GET' }), options: { ok?: readonly number[]; token?: string; timeoutMs?: number } = {}): Promise<ApiResult> {
    let result: ApiResult;
    let method = 'GET';
    const tracked = () => { const value = init(); method = (value.method ?? 'GET').toUpperCase(); return value; };
    try {
      result = await this.connector.apiRequest(this.spec.platform, url, tracked, options);
    } catch (error) {
      if (error instanceof SocialAuthError) throw new OpError(error.message, error.kind);
      const sent = method !== 'GET' && this.spec.impact === 'consequential';
      throw new OpError(sent
        ? `${OAUTH_PLATFORMS[this.spec.platform].name} could not be reached while the request was being sent; check the account before retrying.`
        : `${OAUTH_PLATFORMS[this.spec.platform].name} could not be reached.`, sent ? 'uncertain' : 'unreachable');
    }
    if (!(options.ok ?? [200]).includes(result.status)) throw classify(this.spec, result);
    return result;
  }
}

type Handler = (call: Call, parameters: Record<string, unknown>) => Promise<{ data: unknown; evidence?: Record<string, unknown> }>;

const read = (items: Record<string, unknown>[]) => ({ data: untrusted(items), evidence: { count: items.length } });

// ------------------------------------------------------------------ Instagram

async function instagramUserId(call: Call): Promise<string> {
  const me = asRecord((await call.api(`${IG}/me?fields=user_id`)).body);
  const id = String(me['user_id'] ?? me['id'] ?? '');
  if (!/^\d{1,30}$/.test(id)) throw new OpError('Instagram did not return the account id.', 'rejected');
  return id;
}

async function instagramPublish(call: Call, parameters: Record<string, unknown>) {
  const mediaUrl = publicMediaUrl(parameters['mediaUrl']);
  const mediaType = parameters['mediaType'] === undefined ? 'IMAGE' : parameters['mediaType'];
  if (mediaType !== 'IMAGE' && mediaType !== 'REELS') throw new OpError('mediaType must be IMAGE or REELS.', 'invalid');
  const caption = textParam(parameters['caption'], 'caption', 2200, false);
  const userId = await instagramUserId(call);
  // 1. Media container: Instagram downloads the media from the URL.
  const container = asRecord((await call.api(`${IG}/${userId}/media`, () => ({ method: 'POST', ...form({
    ...(mediaType === 'IMAGE' ? { image_url: mediaUrl } : { video_url: mediaUrl, media_type: 'REELS' }),
    ...(caption ? { caption } : {}),
  }) }))).body);
  const containerId = String(container['id'] ?? '');
  if (!/^\d{1,30}$/.test(containerId)) throw new OpError('Instagram did not create a media container.', 'rejected');
  // 2. Wait until Instagram finished processing (videos take a while). Nothing is public yet.
  const attempts = mediaType === 'REELS' ? 36 : 6;
  for (let attempt = 0; ; attempt++) {
    const state = str(asRecord((await call.api(`${IG}/${containerId}?fields=status_code`)).body)['status_code']);
    if (state === 'FINISHED') break;
    if (state === 'ERROR' || state === 'EXPIRED') throw new OpError(`Instagram could not process the media (${state}); nothing was published.`, 'rejected');
    if (attempt + 1 >= attempts) throw new OpError('Instagram is still processing the media; nothing was published. Try again later.', 'rejected');
    await call.connector.sleep(mediaType === 'REELS' ? 5000 : 1500);
  }
  // 3. Publish.
  const published = asRecord((await call.api(`${IG}/${userId}/media_publish`, () => ({ method: 'POST', ...form({ creation_id: containerId }) }))).body);
  const mediaId = String(published['id'] ?? '');
  if (!mediaId) throw new OpError('Instagram did not confirm the publication; check the account before retrying.', 'uncertain');
  return { data: { published: true, mediaId }, evidence: { mediaId, mediaType } };
}

// ------------------------------------------------------------------ Facebook Pages

async function facebookPages(call: Call, withToken: boolean): Promise<Record<string, unknown>[]> {
  const fields = withToken ? 'id,name,access_token' : 'id,name';
  return asArray(asRecord((await call.api(`${FB}/me/accounts?fields=${fields}&limit=100`)).body)['data']);
}

/** A Page access token for this call only (fetched fresh, never stored, returned or logged). */
async function pageToken(call: Call, pageId: string | undefined): Promise<{ pageId: string; token: string }> {
  const pages = await facebookPages(call, true);
  const page = pageId ? pages.find((entry) => entry['id'] === pageId) : pages.length === 1 ? pages[0] : undefined;
  if (!page) {
    if (!pages.length) throw new OpError('This Facebook account manages no Pages that JARVIS was granted (pages_show_list).', 'rejected');
    throw new OpError(pageId ? 'That Page is not one of the Pages this account granted to JARVIS.' : `Specify pageId: this account manages ${pages.length} Pages (see facebook:profile).`, 'invalid');
  }
  const token = str(page['access_token']);
  if (!token) throw new OpError('Facebook did not return a Page token (pages_manage_posts or pages_read_engagement missing).', 'scope');
  return { pageId: String(page['id']), token };
}

const PAGE_ID = /^\d{1,30}$/;
const FB_POST_ID = /^(\d{1,30})_(\d{1,30})$/;

// ------------------------------------------------------------------ X

async function xUserId(call: Call): Promise<string> {
  const id = String(asRecord(asRecord((await call.api(`${XAPI}/users/me`)).body)['data'])['id'] ?? '');
  if (!/^\d{1,25}$/.test(id)) throw new OpError('X did not return the account id.', 'rejected');
  return id;
}

// ------------------------------------------------------------------ LinkedIn

function linkedInHeaders(call: Call): Record<string, string> {
  const configured = call.connector.env['JARVIS_LINKEDIN_API_VERSION']?.trim();
  return { 'LinkedIn-Version': configured && /^\d{6}$/.test(configured) ? configured : DEFAULT_LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' };
}

async function linkedInMember(call: Call): Promise<{ id: string; name?: string }> {
  const info = asRecord((await call.api(`${LI}/v2/userinfo`)).body);
  const id = str(info['sub']);
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new OpError('LinkedIn did not return the member id.', 'rejected');
  const name = str(info['name']);
  return { id, ...(name ? { name } : {}) };
}

const LINKEDIN_URN = /^urn:li:(?:share|ugcPost):\d{1,30}$/;

// ------------------------------------------------------------------ YouTube

/** The upload file: one regular file directly inside the configured social outbox, resolved without links escaping it. */
function outboxVideo(outboxDir: string, value: unknown): { path: string; size: number; type: string } {
  if (typeof value !== 'string' || !OUTBOX_FILE.test(value) || value.includes('..') || value.trim() !== value) {
    throw new OpError('file must be the name of one video file in the JARVIS social outbox folder.', 'invalid');
  }
  const type = VIDEO_TYPES[extname(value).toLowerCase()];
  if (!type) throw new OpError('That file type is not a supported video format.', 'invalid');
  let root: string; let path: string;
  try {
    root = realpathSync(outboxDir);
    path = realpathSync(join(root, value));
  } catch {
    throw new OpError('That file is not in the JARVIS social outbox folder.', 'invalid');
  }
  if (!path.startsWith(root.endsWith(sep) ? root : root + sep) || path.slice(root.length + 1).includes(sep)) {
    throw new OpError('That file is not in the JARVIS social outbox folder.', 'invalid');
  }
  const stats = statSync(path);
  if (!stats.isFile() || stats.size === 0) throw new OpError('That outbox entry is not a non-empty file.', 'invalid');
  if (stats.size > 256 * 1024 ** 3) throw new OpError('The file is larger than YouTube accepts (256 GB).', 'invalid');
  return { path, size: stats.size, type };
}

function youtubeText(value: unknown, name: string, max: number, required: boolean): string | undefined {
  const text = textParam(value, name, max, required);
  if (text && /[<>]/.test(text)) throw new OpError(`${name} cannot contain < or > (YouTube rejects them).`, 'invalid');
  return text;
}

async function youtubeUpload(call: Call, parameters: Record<string, unknown>) {
  const file = outboxVideo(call.connector.outboxDir, parameters['file']);
  const title = youtubeText(parameters['title'], 'title', 100, true)!;
  const description = youtubeText(parameters['description'], 'description', 5000, false);
  const privacyStatus = parameters['privacyStatus'] === undefined ? 'private' : parameters['privacyStatus'];
  if (privacyStatus !== 'private' && privacyStatus !== 'unlisted' && privacyStatus !== 'public') throw new OpError('privacyStatus must be private, unlisted or public.', 'invalid');
  // 1. Resumable session (metadata only; no video is created until the bytes arrive).
  const session = await call.api(`${YT_UPLOAD}?uploadType=resumable&part=snippet,status`, () => ({
    method: 'POST',
    ...json({ snippet: { title, ...(description ? { description } : {}) }, status: { privacyStatus } }, { 'X-Upload-Content-Length': String(file.size), 'X-Upload-Content-Type': file.type }),
  }));
  const location = session.headers.get('location') ?? '';
  if (!location.startsWith(`${YT_UPLOAD}?`) && !location.startsWith(`${YT_UPLOAD}/`)) throw new OpError('YouTube did not open an upload session.', 'rejected');
  // 2. The bytes, streamed from the outbox file.
  const uploaded = asRecord((await call.api(location, () => ({
    method: 'PUT',
    headers: { 'Content-Type': file.type, 'Content-Length': String(file.size) },
    body: Readable.toWeb(createReadStream(file.path)) as unknown as RequestInit['body'],
    duplex: 'half',
  } as RequestInit), { ok: [200, 201], timeoutMs: UPLOAD_TIMEOUT_MS })).body);
  const videoId = str(uploaded['id']);
  if (!videoId) throw new OpError('YouTube did not confirm the upload; check the channel before retrying.', 'uncertain');
  const uploadStatus = str(asRecord(uploaded['status'])['uploadStatus']) ?? 'uploaded';
  return { data: { uploaded: true, videoId, privacyStatus, uploadStatus, note: 'YouTube processes the video after upload; it may take a while to become playable.' }, evidence: { videoId, privacyStatus } };
}

// ------------------------------------------------------------------ handlers

const HANDLERS: Readonly<Record<string, Handler>> = {
  'instagram:profile': async (call) => {
    const me = asRecord((await call.api(`${IG}/me?fields=user_id,username,name,account_type,media_count`)).body);
    return { data: untrusted({ id: me['user_id'] ?? me['id'], username: me['username'], name: clip(me['name']), accountType: me['account_type'], mediaCount: me['media_count'] }) };
  },
  'instagram:list_media': async (call, p) => {
    const limit = limitParam(p['limit'], 10, 1, 50);
    const items = asArray(asRecord((await call.api(`${IG}/me/media?fields=id,caption,media_type,permalink,timestamp&limit=${limit}`)).body)['data'])
      .map((m) => ({ id: m['id'], mediaType: m['media_type'], caption: clip(m['caption']), permalink: m['permalink'], timestamp: m['timestamp'] }));
    return read(items);
  },
  'instagram:publish_media': instagramPublish,

  'facebook:profile': async (call) => {
    const me = asRecord((await call.api(`${FB}/me?fields=id,name`)).body);
    let pages: Array<{ id: unknown; name: unknown }> | undefined;
    try { pages = (await facebookPages(call, false)).map((page) => ({ id: page['id'], name: clip(page['name']) })); } catch { pages = undefined; }
    return { data: untrusted({ id: me['id'], name: clip(me['name']), pages: pages ?? 'not granted (pages_show_list)' }), evidence: { pages: pages?.length ?? 0 } };
  },
  'facebook:list_page_posts': async (call, p) => {
    const limit = limitParam(p['limit'], 10, 1, 50);
    const page = await pageToken(call, p['pageId'] === undefined ? undefined : idParam(p['pageId'], 'pageId', PAGE_ID));
    const items = asArray(asRecord((await call.api(`${FB}/${page.pageId}/posts?fields=id,message,created_time,permalink_url&limit=${limit}`, undefined, { token: page.token })).body)['data'])
      .map((post) => ({ id: post['id'], message: clip(post['message']), createdTime: post['created_time'], permalink: post['permalink_url'] }));
    return read(items);
  },
  'facebook:publish_page_post': async (call, p) => {
    const text = textParam(p['text'], 'text', 63206)!;
    const page = await pageToken(call, p['pageId'] === undefined ? undefined : idParam(p['pageId'], 'pageId', PAGE_ID));
    const result = asRecord((await call.api(`${FB}/${page.pageId}/feed`, () => ({ method: 'POST', ...form({ message: text }) }), { token: page.token })).body);
    const postId = str(result['id']);
    if (!postId) throw new OpError('Facebook did not confirm the post; check the Page before retrying.', 'uncertain');
    return { data: { published: true, postId, pageId: page.pageId }, evidence: { postId, pageId: page.pageId } };
  },
  'facebook:delete_page_post': async (call, p) => {
    const postId = idParam(p['postId'], 'postId (format <pageId>_<postId>)', FB_POST_ID);
    const page = await pageToken(call, FB_POST_ID.exec(postId)![1]);
    const result = asRecord((await call.api(`${FB}/${postId}`, () => ({ method: 'DELETE' }), { token: page.token })).body);
    if (result['success'] !== true) throw new OpError('Facebook did not confirm the deletion.', 'uncertain');
    return { data: { deleted: true, postId }, evidence: { postId } };
  },

  'x:profile': async (call) => {
    const user = asRecord(asRecord((await call.api(`${XAPI}/users/me?user.fields=name,username,public_metrics,created_at`)).body)['data']);
    return { data: untrusted({ id: user['id'], username: user['username'], name: clip(user['name']), publicMetrics: user['public_metrics'], createdAt: user['created_at'] }) };
  },
  'x:list_posts': async (call, p) => {
    const limit = limitParam(p['limit'], 10, 5, 100); // X accepts 5..100
    const id = await xUserId(call);
    const items = asArray(asRecord((await call.api(`${XAPI}/users/${id}/tweets?max_results=${limit}&tweet.fields=created_at,public_metrics`)).body)['data'])
      .map((post) => ({ id: post['id'], text: clip(post['text']), createdAt: post['created_at'], publicMetrics: post['public_metrics'] }));
    return read(items);
  },
  'x:publish_post': async (call, p) => {
    // X counts characters with its own weighting (280 for standard accounts, more with Premium); X enforces it.
    const text = textParam(p['text'], 'text', 25_000)!;
    const created = asRecord(asRecord((await call.api(`${XAPI}/tweets`, () => ({ method: 'POST', ...json({ text }) }), { ok: [201, 200] })).body)['data']);
    const postId = str(created['id']);
    if (!postId) throw new OpError('X did not confirm the post; check the account before retrying.', 'uncertain');
    return { data: { published: true, postId }, evidence: { postId } };
  },
  'x:delete_post': async (call, p) => {
    const postId = idParam(p['postId'], 'postId', /^\d{1,25}$/);
    const result = asRecord(asRecord((await call.api(`${XAPI}/tweets/${postId}`, () => ({ method: 'DELETE' }))).body)['data']);
    if (result['deleted'] !== true) throw new OpError('X did not confirm the deletion.', 'uncertain');
    return { data: { deleted: true, postId }, evidence: { postId } };
  },

  'linkedin:profile': async (call) => {
    const member = await linkedInMember(call);
    return { data: untrusted({ id: member.id, name: clip(member.name) }) };
  },
  'linkedin:publish_post': async (call, p) => {
    const text = textParam(p['text'], 'text', 3000)!;
    const visibility = p['visibility'] === undefined ? 'PUBLIC' : p['visibility'];
    if (visibility !== 'PUBLIC' && visibility !== 'CONNECTIONS') throw new OpError('visibility must be PUBLIC or CONNECTIONS.', 'invalid');
    const member = await linkedInMember(call);
    const result = await call.api(`${LI}/rest/posts`, () => ({
      method: 'POST',
      ...json({
        author: `urn:li:person:${member.id}`, commentary: escapeLinkedInText(text), visibility,
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
      }, linkedInHeaders(call)),
    }), { ok: [201] });
    const postUrn = result.headers.get('x-restli-id') ?? str(asRecord(result.body)['id']);
    if (!postUrn || !LINKEDIN_URN.test(postUrn)) throw new OpError('LinkedIn did not confirm the post; check the profile before retrying.', 'uncertain');
    return { data: { published: true, postUrn, visibility }, evidence: { postUrn } };
  },
  'linkedin:delete_post': async (call, p) => {
    const postUrn = idParam(p['postUrn'], 'postUrn (urn:li:share:… or urn:li:ugcPost:…)', LINKEDIN_URN);
    await call.api(`${LI}/rest/posts/${encodeURIComponent(postUrn)}`, () => ({ method: 'DELETE', headers: linkedInHeaders(call) }), { ok: [204, 200] });
    return { data: { deleted: true, postUrn }, evidence: { postUrn } };
  },

  'youtube:profile': async (call) => {
    const channel = asArray(asRecord((await call.api(`${YTAPI}/channels?part=snippet,statistics&mine=true`)).body)['items'])[0];
    if (!channel) throw new OpError('This Google account has no YouTube channel.', 'rejected');
    const snippet = asRecord(channel['snippet']);
    const stats = asRecord(channel['statistics']);
    return { data: untrusted({ id: channel['id'], title: clip(snippet['title']), customUrl: snippet['customUrl'], subscriberCount: stats['subscriberCount'], videoCount: stats['videoCount'], viewCount: stats['viewCount'] }) };
  },
  'youtube:list_videos': async (call, p) => {
    const limit = limitParam(p['limit'], 10, 1, 50);
    const channel = asArray(asRecord((await call.api(`${YTAPI}/channels?part=contentDetails&mine=true`)).body)['items'])[0];
    const uploads = str(asRecord(asRecord(asRecord(channel)['contentDetails'])['relatedPlaylists'])['uploads']);
    if (!uploads || !/^[A-Za-z0-9_-]{2,64}$/.test(uploads)) throw new OpError('This Google account has no YouTube channel uploads list.', 'rejected');
    const items = asArray(asRecord((await call.api(`${YTAPI}/playlistItems?part=snippet,contentDetails&playlistId=${uploads}&maxResults=${limit}`)).body)['items'])
      .map((item) => {
        const snippet = asRecord(item['snippet']);
        return { videoId: asRecord(item['contentDetails'])['videoId'], title: clip(snippet['title']), publishedAt: snippet['publishedAt'] };
      });
    return read(items);
  },
  'youtube:upload_video': youtubeUpload,
  'youtube:delete_video': async (call, p) => {
    const videoId = idParam(p['videoId'], 'videoId', /^[A-Za-z0-9_-]{11}$/);
    await call.api(`${YTAPI}/videos?id=${videoId}`, () => ({ method: 'DELETE' }), { ok: [204, 200] });
    return { data: { deleted: true, videoId }, evidence: { videoId } };
  },
};

// ------------------------------------------------------------------ entry point

const FAILURE_KIND: Partial<Record<ErrorKind, FailureKind>> = {
  unsupported: 'unsupported', tier: 'unsupported', scope: 'blocked', not_connected: 'unavailable', auth: 'unavailable',
  rate_limited: 'unavailable', unreachable: 'unavailable',
};

export async function executeSocialOperation(connector: SocialConnector, account: SocialAccountId, operation: string, parameters: Record<string, unknown>): Promise<ExecutionResult> {
  const spec = socialOperation(operation);
  const handler = HANDLERS[operation];
  if (!spec || !handler || spec.platform !== account) {
    return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: `Unsupported ${account} operation.`, failureKind: 'unsupported', evidence: { integration: account, operation, errorType: 'unsupported' } };
  }
  const evidence = { integration: spec.platform, operation };
  try {
    const granted = connector.grantedScopes(spec.platform);
    if (granted && !spec.scopes.some((scope) => granted.includes(scope))) throw scopeMissing(spec);
    const result = await handler(new Call(connector, spec), parameters ?? {});
    return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: result.data, evidence: { ...evidence, ...(result.evidence ?? {}) } };
  } catch (raw) {
    const error = raw instanceof OpError ? raw
      : raw instanceof SocialAuthError ? new OpError(raw.message, raw.kind)
        : raw instanceof SocialConnectError ? new OpError(raw.message, spec.impact === 'consequential' ? 'uncertain' : 'unreachable')
          : new OpError(`The ${OAUTH_PLATFORMS[spec.platform].name} operation failed unexpectedly.`, spec.impact === 'consequential' ? 'uncertain' : 'rejected');
    const failureKind = FAILURE_KIND[error.kind];
    return {
      success: false,
      outcome: error.kind === 'uncertain' ? VerificationOutcome.UNCERTAIN : VerificationOutcome.VERIFIED_FAILURE,
      error: error.message,
      ...(failureKind ? { failureKind } : {}),
      evidence: { ...evidence, errorType: error.kind, ...error.extra },
    };
  }
}

