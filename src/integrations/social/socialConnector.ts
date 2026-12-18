/**
 * Social account connector: links Instagram, Facebook, X, LinkedIn and YouTube through each platform's official
 * OAuth 2.0 sign-in page (authorization code, PKCE S256 where supported; YouTube can also use Google's device-code
 * flow), and Telegram through a bot token verified with getMe.
 *
 * Security rules:
 *  - access/refresh tokens, client secrets and bot tokens live only in the encrypted local secret store
 *    (EncryptedJsonFile, AES-256-GCM keyed from the owner control token) under %LOCALAPPDATA%\JARVIS\secrets by
 *    default: never in the repository, OneDrive, logs, audit records or any API response;
 *  - a sign-in request is bound to a random 256-bit state (and PKCE verifier) kept in memory for 10 minutes and
 *    usable once; a callback with an unknown, reused, expired or cross-platform state is rejected;
 *  - "connected" is reported only after a cheap authenticated API call succeeded (as the WhatsApp adapter does);
 *    an unverifiable account is "error", never "connected".
 */
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionResult } from '../../core/types.js';
import { EncryptedJsonFile } from '../../memory/encryptedJsonFile.js';
import type { IntegrationAdapter, IntegrationStatus } from '../types.js';
import { OAUTH_PLATFORMS, SOCIAL_PLATFORM_IDS, type OAuthPlatform, type SocialPlatformId } from './platforms.js';
import { executeSocialOperation } from './socialOperations.js';

export type SocialAccountId = SocialPlatformId | 'telegram';
export const SOCIAL_ACCOUNT_IDS: readonly SocialAccountId[] = [...SOCIAL_PLATFORM_IDS, 'telegram'];
export type SocialConnectionState = 'not_configured' | 'disconnected' | 'connected' | 'error';

export interface SocialStatus {
  readonly platform: SocialAccountId;
  readonly state: SocialConnectionState;
  /** Non-sensitive explanation: never a token, secret, code or phone number. */
  readonly detail: string;
  readonly checkedAt: number;
  /** Where the owner's client credentials come from, when configured. */
  readonly clientSource?: 'env' | 'store';
  /** Redirect URI to register with the platform (OAuth platforms only). */
  readonly redirectUri?: string;
}

interface StoredClient { clientId: string; clientSecret?: string }
interface StoredAccount { accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string; obtainedAt: number }
interface Vault {
  version: 1;
  clients: Partial<Record<SocialPlatformId, StoredClient>>;
  accounts: Partial<Record<SocialAccountId, StoredAccount>>;
}

interface PendingSignIn { platform: SocialPlatformId; verifier?: string; deviceId: string; expiresAt: number; redirectUri: string }
interface PendingDevice { deviceCode: string; deviceId: string; expiresAt: number; intervalMs: number; nextPollAt: number }

type Env = Readonly<Record<string, string | undefined>>;
type Fetch = typeof fetch;

export const SIGN_IN_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 32;
const STATUS_CACHE_MS = 30_000;
const HTTP_TIMEOUT_MS = 10_000;
const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_BOT_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const OAUTH_ERROR_CODE = /^[a-z_]{1,64}$/;

export class SocialConnectError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'SocialConnectError'; }
}

/** Raised when the stored sign-in cannot be used any more and the owner must connect again. */
class ReauthRequired extends Error {}

const b64url = (buffer: Buffer): string => buffer.toString('base64url');
export const pkceChallenge = (verifier: string): string => b64url(createHash('sha256').update(verifier).digest());

const LOOPBACK_BASE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** Default secret-store location: outside the repository and synced folders (same base as the WhatsApp bridge). */
export function defaultSocialStorePath(env: Env = process.env): string {
  if (env.JARVIS_SOCIAL_TOKEN_STORE) return env.JARVIS_SOCIAL_TOKEN_STORE;
  return join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'JARVIS', 'secrets', 'social-accounts.enc');
}

/**
 * Loopback base URL of the callback route. JARVIS_OAUTH_REDIRECT_BASE may change scheme/host/port but must stay on
 * loopback: the callback carries an authorization code and must never be served from another machine.
 */
export function resolveRedirectBase(env: Env = process.env): string {
  const configured = env.JARVIS_OAUTH_REDIRECT_BASE?.trim().replace(/\/+$/, '');
  if (configured && LOOPBACK_BASE.test(configured)) return configured;
  const port = Number(env.PORT || 3000);
  return `http://127.0.0.1:${Number.isSafeInteger(port) && port > 0 && port < 65536 ? port : 3000}`;
}

export interface SocialConnectorOptions {
  /** Owner control token: keys the encrypted secret store. Without it nothing can be stored. */
  ownerControlToken?: string;
  storePath?: string;
  env?: Env;
  fetch?: Fetch;
  now?: () => number;
  redirectBase?: string;
  /** Folder YouTube uploads are read from (default %LOCALAPPDATA%\JARVIS\social-outbox). */
  outboxDir?: string;
  /** Delay used while waiting for a platform to finish processing media (tests replace it). */
  sleep?: (ms: number) => Promise<void>;
}

/** Default social outbox: the only folder an upload operation may read, outside the repository and synced folders. */
export function defaultSocialOutbox(env: Env = process.env): string {
  if (env.JARVIS_SOCIAL_OUTBOX_DIR) return env.JARVIS_SOCIAL_OUTBOX_DIR;
  return join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'JARVIS', 'social-outbox');
}

/** Why an authenticated platform call could not be made (no network request carried a usable token). */
export class SocialAuthError extends Error {
  constructor(message: string, readonly kind: 'not_connected' | 'auth') { super(message); this.name = 'SocialAuthError'; }
}

export interface ApiResult { status: number; body: unknown; headers: Headers }

export interface StartConnectResult { authorizeUrl: string; redirectUri: string; expiresAt: number }
export interface DeviceCodeStart { handle: string; userCode: string; verificationUrl: string; expiresAt: number; intervalSeconds: number }
export type DisconnectResult = { removed: boolean; revoked: 'revoked' | 'failed' | 'not_supported' | 'not_connected'; note?: string };

export class SocialConnector {
  /** Configuration environment (read-only; operations read API version overrides from it). */
  readonly env: Env;
  private readonly fetchImpl: Fetch;
  private readonly now: () => number;
  private readonly file?: EncryptedJsonFile<Vault>;
  private vault?: Vault;
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly pendingDevice = new Map<string, PendingDevice>();
  private readonly statusCache = new Map<SocialAccountId, SocialStatus>();
  private readonly refreshing = new Map<SocialAccountId, Promise<StoredAccount>>();
  readonly redirectBase: string;
  readonly outboxDir: string;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SocialConnectorOptions = {}) {
    this.env = options.env ?? process.env;
    this.outboxDir = options.outboxDir ?? defaultSocialOutbox(this.env);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.redirectBase = options.redirectBase ?? resolveRedirectBase(this.env);
    const token = options.ownerControlToken;
    if (token && token.length >= 32) {
      this.file = new EncryptedJsonFile<Vault>(options.storePath ?? defaultSocialStorePath(this.env), token, 'JARVIS-SOCIAL-ACCOUNTS-V1');
    }
  }

  get storeAvailable(): boolean { return Boolean(this.file); }

  redirectUri(platform: SocialPlatformId): string {
    return `${this.redirectBase}/api/integrations/social/${platform}/callback`;
  }

  // ------------------------------------------------------------------ secret store

  private load(): Vault {
    if (!this.file) throw new SocialConnectError('The owner control token is not configured, so the local secret store is unavailable.', 503);
    if (!this.vault) {
      const stored = this.file.read();
      this.vault = stored && stored.version === 1 ? { version: 1, clients: stored.clients ?? {}, accounts: stored.accounts ?? {} } : { version: 1, clients: {}, accounts: {} };
    }
    return this.vault;
  }

  private save(mutate: (vault: Vault) => void): void {
    const current = this.load();
    const next: Vault = { version: 1, clients: { ...current.clients }, accounts: { ...current.accounts } };
    mutate(next);
    this.file!.write(next);
    this.vault = next;
  }

  /** Owner-supplied client credentials: environment first, then the secret store. */
  clientFor(platform: SocialPlatformId): (StoredClient & { source: 'env' | 'store' }) | null {
    const config = OAUTH_PLATFORMS[platform];
    const envId = this.env[`${config.envPrefix}_CLIENT_ID`]?.trim();
    if (envId) {
      const secret = this.env[`${config.envPrefix}_CLIENT_SECRET`]?.trim();
      if (config.secretRequired && !secret) return null;
      return { clientId: envId, ...(secret ? { clientSecret: secret } : {}), source: 'env' };
    }
    if (!this.file) return null;
    let stored: StoredClient | undefined;
    try { stored = this.load().clients[platform]; } catch { return null; }
    if (!stored || (config.secretRequired && !stored.clientSecret)) return null;
    return { ...stored, source: 'store' };
  }

  setClient(platform: SocialPlatformId, clientId: string, clientSecret?: string): void {
    if (!/^[\x21-\x7e]{4,256}$/.test(clientId)) throw new SocialConnectError('clientId must be 4-256 printable characters.');
    if (clientSecret !== undefined && !/^[\x21-\x7e]{8,512}$/.test(clientSecret)) throw new SocialConnectError('clientSecret must be 8-512 printable characters.');
    if (OAUTH_PLATFORMS[platform].secretRequired && clientSecret === undefined) throw new SocialConnectError(`${OAUTH_PLATFORMS[platform].name} requires a client secret.`);
    this.save((vault) => { vault.clients[platform] = { clientId, ...(clientSecret ? { clientSecret } : {}) }; });
    this.statusCache.delete(platform);
  }

  clearClient(platform: SocialPlatformId): boolean {
    const existed = Boolean(this.load().clients[platform]);
    if (existed) this.save((vault) => { delete vault.clients[platform]; });
    this.statusCache.delete(platform);
    return existed;
  }

  private requireClient(platform: SocialPlatformId): StoredClient {
    const client = this.clientFor(platform);
    if (!client) throw new SocialConnectError(`${OAUTH_PLATFORMS[platform].name} is not configured: supply the client id${OAUTH_PLATFORMS[platform].secretRequired ? ' and secret' : ''} first.`, 409);
    return client;
  }

  private scopes(config: OAuthPlatform): string {
    const override = this.env[`${config.envPrefix}_SCOPES`]?.trim();
    const list = override && /^[\w.:/,\s-]{1,1000}$/.test(override) ? override.split(/[\s,]+/).filter(Boolean) : config.scopes;
    return list.join(config.scopeSeparator);
  }

  // ------------------------------------------------------------------ authorization code + PKCE

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(key);
    for (const [key, entry] of this.pendingDevice) if (entry.expiresAt <= now) this.pendingDevice.delete(key);
  }

  /** Builds the platform's sign-in URL; state and PKCE verifier stay server-side. */
  startConnect(platform: SocialPlatformId, deviceId: string): StartConnectResult {
    const config = OAUTH_PLATFORMS[platform];
    const client = this.requireClient(platform);
    this.load(); // the store must be usable before the owner is sent to sign in
    this.prune();
    if (this.pending.size >= MAX_PENDING) throw new SocialConnectError('Too many sign-in requests are in progress; try again in a few minutes.', 429);
    const state = b64url(randomBytes(32));
    const verifier = config.pkce ? b64url(randomBytes(48)) : undefined;
    const redirectUri = this.redirectUri(platform);
    const expiresAt = this.now() + SIGN_IN_TTL_MS;
    this.pending.set(state, { platform, deviceId, expiresAt, redirectUri, ...(verifier ? { verifier } : {}) });
    const url = new URL(config.authorizeUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', client.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', this.scopes(config));
    url.searchParams.set('state', state);
    if (verifier) {
      url.searchParams.set('code_challenge', pkceChallenge(verifier));
      url.searchParams.set('code_challenge_method', 'S256');
    }
    for (const [key, value] of Object.entries(config.extraAuthorizeParams ?? {})) url.searchParams.set(key, value);
    return { authorizeUrl: url.toString(), redirectUri, expiresAt };
  }

  /** Number of sign-in requests waiting for a callback (diagnostics and tests). */
  get pendingCount(): number { this.prune(); return this.pending.size; }

  /**
   * Validates the callback (state is single-use, unexpired and bound to this platform) and exchanges the code.
   * Returns the device that started the sign-in so the caller can audit it.
   */
  async completeConnect(platform: SocialPlatformId, params: URLSearchParams): Promise<{ deviceId: string }> {
    const state = params.get('state') ?? '';
    const pending = state.length >= 20 && state.length <= 128 ? this.pending.get(state) : undefined;
    if (pending) this.pending.delete(state); // single use, even when the rest fails
    if (!pending || pending.platform !== platform || pending.expiresAt <= this.now()) {
      throw new SocialConnectError('Unknown, expired or already used sign-in request. Start the connection again from JARVIS.');
    }
    const error = params.get('error');
    if (error) {
      throw new SocialConnectError(`Sign-in was not completed (${OAUTH_ERROR_CODE.test(error) ? error : 'denied'}).`);
    }
    const code = params.get('code') ?? '';
    if (!code || code.length > 4096) throw new SocialConnectError('The sign-in response has no authorization code.');
    const config = OAUTH_PLATFORMS[platform];
    const client = this.requireClient(platform);
    const form: Record<string, string> = { grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri };
    if (pending.verifier) form['code_verifier'] = pending.verifier;
    const response = config.tokenRequestMethod === 'GET'
      ? await this.request(this.withQuery(config.tokenUrl, { ...form, client_id: client.clientId, client_secret: client.clientSecret ?? '' }), { method: 'GET' })
      : await this.tokenPost(config, client, form);
    let account = this.exchangeResult(response, 'The platform did not issue an access token.');
    if (config.longLived) account = await this.upgradeLongLived(config, client, account);
    this.save((vault) => { vault.accounts[platform] = account; });
    this.statusCache.delete(platform);
    return { deviceId: pending.deviceId };
  }

  private withQuery(base: string, query: Record<string, string>): string {
    const url = new URL(base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  private async tokenPost(config: OAuthPlatform, client: StoredClient, form: Record<string, string>): Promise<HttpResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const body = new URLSearchParams(form);
    if (config.clientAuth === 'basic' && client.clientSecret) {
      headers['Authorization'] = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString('base64')}`;
    } else {
      body.set('client_id', client.clientId);
      if (client.clientSecret) body.set('client_secret', client.clientSecret);
    }
    return this.request(config.tokenUrl, { method: 'POST', headers, body: body.toString() });
  }

  /** A first token exchange: a rejected grant is a failed sign-in, not an expired one. */
  private exchangeResult(result: HttpResult, failure: string): StoredAccount {
    try {
      return this.parseToken(result, failure);
    } catch (error) {
      if (error instanceof ReauthRequired) throw new SocialConnectError(`${failure} (invalid_grant)`, 502);
      throw error;
    }
  }

  private parseToken(result: HttpResult, failure: string, previous?: StoredAccount): StoredAccount {
    let body = result.body as Record<string, unknown> | undefined;
    // Instagram Login wraps the code exchange result in data[0].
    if (body && Array.isArray(body['data']) && body['data'][0] && typeof body['data'][0] === 'object') body = body['data'][0] as Record<string, unknown>;
    const accessToken = body?.['access_token'];
    if (result.status !== 200 || typeof accessToken !== 'string' || !accessToken || accessToken.length > 8192) {
      const code = typeof body?.['error'] === 'string' && OAUTH_ERROR_CODE.test(body['error']) ? body['error'] : undefined;
      if (code === 'invalid_grant') throw new ReauthRequired();
      throw new SocialConnectError(code ? `${failure} (${code})` : failure, 502);
    }
    const expiresIn = Number(body?.['expires_in']);
    const refresh = body?.['refresh_token'];
    const scopeValue = body?.['scope'] ?? body?.['permissions'];
    const scope = Array.isArray(scopeValue) ? scopeValue.filter((s) => typeof s === 'string').join(' ') : typeof scopeValue === 'string' ? scopeValue : previous?.scope;
    const refreshToken = typeof refresh === 'string' && refresh ? refresh : previous?.refreshToken;
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      ...(scope ? { scope: scope.slice(0, 1000) } : {}),
      obtainedAt: this.now(),
    };
  }

  /** Meta issues one-hour tokens from the code exchange; swap them for long-lived (about 60 day) tokens. */
  private async upgradeLongLived(config: OAuthPlatform, client: StoredClient, account: StoredAccount): Promise<StoredAccount> {
    const url = config.longLived === 'instagram'
      ? this.withQuery('https://graph.instagram.com/access_token', { grant_type: 'ig_exchange_token', client_secret: client.clientSecret ?? '', access_token: account.accessToken })
      : this.withQuery(config.tokenUrl, { grant_type: 'fb_exchange_token', client_id: client.clientId, client_secret: client.clientSecret ?? '', fb_exchange_token: account.accessToken });
    try {
      return this.parseToken(await this.request(url, { method: 'GET' }), 'Long-lived token exchange failed', account);
    } catch {
      return account; // keep the short-lived token; status reports when it expires
    }
  }

  // ------------------------------------------------------------------ refresh

  private async freshAccount(platform: SocialPlatformId, force = false): Promise<StoredAccount> {
    const account = this.load().accounts[platform];
    if (!account) throw new ReauthRequired();
    const config = OAUTH_PLATFORMS[platform];
    const now = this.now();
    const expired = account.expiresAt !== undefined && account.expiresAt <= now + 60_000;
    let due = force || expired;
    if (config.refresh === 'instagram') {
      // Long-lived Instagram tokens refresh only after 24 hours and before expiry; refresh in the last 7 days.
      due = account.expiresAt !== undefined && account.expiresAt > now && account.expiresAt - now < 7 * 86_400_000 && now - account.obtainedAt > 86_400_000;
      if (account.expiresAt !== undefined && account.expiresAt <= now) throw new ReauthRequired();
    }
    if (!due) return account;
    if (config.refresh === 'none' || (config.refresh === 'standard' && !account.refreshToken)) {
      if (expired) throw new ReauthRequired();
      return account;
    }
    const inFlight = this.refreshing.get(platform);
    if (inFlight) return inFlight;
    const run = this.refresh(platform, config, account).finally(() => this.refreshing.delete(platform));
    this.refreshing.set(platform, run);
    return run;
  }

  private async refresh(platform: SocialPlatformId, config: OAuthPlatform, account: StoredAccount): Promise<StoredAccount> {
    let next: StoredAccount;
    if (config.refresh === 'instagram') {
      const result = await this.request(this.withQuery('https://graph.instagram.com/refresh_access_token', { grant_type: 'ig_refresh_token', access_token: account.accessToken }), { method: 'GET' });
      next = this.parseToken(result, 'Token refresh failed', account);
    } else {
      const client = this.clientFor(platform);
      if (!client) throw new ReauthRequired();
      next = this.parseToken(await this.tokenPost(config, client, { grant_type: 'refresh_token', refresh_token: account.refreshToken! }), 'Token refresh failed', account);
    }
    this.save((vault) => { vault.accounts[platform] = next; });
    return next;
  }

  // ------------------------------------------------------------------ device code (YouTube / Google)

  async startDeviceCode(platform: SocialPlatformId, deviceId: string): Promise<DeviceCodeStart> {
    const config = OAUTH_PLATFORMS[platform];
    if (!config.deviceCodeUrl) throw new SocialConnectError(`${config.name} does not offer device-code sign-in.`, 404);
    const client = this.requireClient(platform);
    this.load();
    this.prune();
    if (this.pendingDevice.size >= MAX_PENDING) throw new SocialConnectError('Too many sign-in requests are in progress.', 429);
    const result = await this.request(config.deviceCodeUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: client.clientId, scope: this.scopes(config) }).toString(),
    });
    const body = result.body as Record<string, unknown> | undefined;
    const deviceCode = body?.['device_code'];
    const userCode = body?.['user_code'];
    const verificationUrl = body?.['verification_url'] ?? body?.['verification_uri'];
    const expiresIn = Number(body?.['expires_in']);
    const interval = Math.min(Math.max(Number(body?.['interval']) || 5, 1), 60);
    if (result.status !== 200 || typeof deviceCode !== 'string' || typeof userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/i.test(userCode)
      || typeof verificationUrl !== 'string' || !/^https:\/\/[\w.-]+\.(?:google|youtube)\.com\//.test(verificationUrl) || !(expiresIn > 0)) {
      throw new SocialConnectError('Google did not start device sign-in (check that the client type allows device codes).', 502);
    }
    const handle = b64url(randomBytes(24));
    const now = this.now();
    const expiresAt = now + Math.min(expiresIn, 1800) * 1000;
    this.pendingDevice.set(handle, { deviceCode, deviceId, expiresAt, intervalMs: interval * 1000, nextPollAt: now + interval * 1000 });
    return { handle, userCode, verificationUrl, expiresAt, intervalSeconds: interval };
  }

  async pollDeviceCode(platform: SocialPlatformId, handle: string): Promise<{ status: 'pending' | 'connected' | 'denied' | 'expired'; deviceId?: string }> {
    this.prune();
    const pending = this.pendingDevice.get(handle);
    if (!pending) return { status: 'expired' };
    const now = this.now();
    if (now < pending.nextPollAt) return { status: 'pending' };
    const config = OAUTH_PLATFORMS[platform];
    const client = this.requireClient(platform);
    pending.nextPollAt = now + pending.intervalMs;
    const result = await this.tokenPost(config, client, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: pending.deviceCode });
    const error = (result.body as Record<string, unknown> | undefined)?.['error'];
    if (result.status !== 200 && error === 'authorization_pending') return { status: 'pending' };
    if (result.status !== 200 && error === 'slow_down') { pending.intervalMs += 5000; pending.nextPollAt = now + pending.intervalMs; return { status: 'pending' }; }
    this.pendingDevice.delete(handle);
    if (result.status !== 200) return { status: error === 'access_denied' ? 'denied' : 'expired' };
    const account = this.exchangeResult(result, 'Google did not issue an access token.');
    this.save((vault) => { vault.accounts[platform] = account; });
    this.statusCache.delete(platform);
    return { status: 'connected', deviceId: pending.deviceId };
  }

  // ------------------------------------------------------------------ Telegram bot token

  private telegramToken(): string | undefined {
    const envToken = this.env.JARVIS_TELEGRAM_BOT_TOKEN?.trim();
    if (envToken) return envToken;
    if (!this.file) return undefined;
    try { return this.load().accounts.telegram?.accessToken; } catch { return undefined; }
  }

  /** Verifies the token with getMe before storing it; returns the bot's public username. */
  async connectTelegramBot(botToken: string): Promise<{ botUsername: string }> {
    if (!TELEGRAM_BOT_TOKEN.test(botToken)) throw new SocialConnectError('That does not look like a Telegram bot token (from @BotFather).');
    this.load();
    const me = await this.telegramGetMe(botToken);
    if (me.kind !== 'ok') throw new SocialConnectError(me.kind === 'rejected' ? 'Telegram rejected the bot token.' : 'Could not reach Telegram to verify the bot token.', me.kind === 'rejected' ? 400 : 502);
    this.save((vault) => { vault.accounts.telegram = { accessToken: botToken, obtainedAt: this.now() }; });
    this.statusCache.delete('telegram');
    return { botUsername: me.username };
  }

  private async telegramGetMe(botToken: string): Promise<{ kind: 'ok'; username: string } | { kind: 'rejected' | 'unreachable' }> {
    let result: HttpResult;
    try { result = await this.request(`${TELEGRAM_API}/bot${botToken}/getMe`, { method: 'GET' }); } catch { return { kind: 'unreachable' }; }
    const body = result.body as { ok?: unknown; result?: { is_bot?: unknown; username?: unknown } } | undefined;
    if (result.status === 200 && body?.ok === true && body.result?.is_bot === true) {
      const username = typeof body.result.username === 'string' && /^\w{3,64}$/.test(body.result.username) ? body.result.username : 'unknown';
      return { kind: 'ok', username };
    }
    return result.status === 401 || result.status === 404 ? { kind: 'rejected' } : { kind: 'unreachable' };
  }

  // ------------------------------------------------------------------ disconnect

  async disconnect(platform: SocialAccountId): Promise<DisconnectResult> {
    const vault = this.load();
    const account = vault.accounts[platform];
    this.statusCache.delete(platform);
    if (platform === 'telegram') {
      if (account) this.save((next) => { delete next.accounts.telegram; });
      const envNote = this.env.JARVIS_TELEGRAM_BOT_TOKEN ? ' JARVIS_TELEGRAM_BOT_TOKEN is still set in the environment; remove it too.' : '';
      return { removed: Boolean(account), revoked: account ? 'not_supported' : 'not_connected', note: `Bot tokens cannot be revoked through the Bot API; use /revoke with @BotFather to invalidate it.${envNote}` };
    }
    if (!account) return { removed: false, revoked: 'not_connected' };
    const config = OAUTH_PLATFORMS[platform];
    let revoked: DisconnectResult['revoked'] = 'not_supported';
    if (config.revoke) {
      try {
        revoked = (await this.revoke(config, account)) ? 'revoked' : 'failed';
      } catch {
        revoked = 'failed';
      }
    }
    // The local copy is always deleted, even when the platform could not be reached.
    this.save((next) => { delete next.accounts[platform]; });
    const note = revoked === 'not_supported'
      ? `${config.name} has no revocation API; remove JARVIS from the account's connected apps to withdraw access.`
      : revoked === 'failed' ? `${config.name} did not confirm revocation; remove JARVIS from the account's connected apps to be sure.` : undefined;
    return { removed: true, revoked, ...(note ? { note } : {}) };
  }

  private async revoke(config: OAuthPlatform, account: StoredAccount): Promise<boolean> {
    const revoke = config.revoke!;
    if (revoke.style === 'bearer-delete') {
      const result = await this.request(revoke.url, { method: 'DELETE', headers: { Authorization: `Bearer ${account.accessToken}` } });
      return result.status === 200;
    }
    const token = revoke.style === 'form-token' ? account.refreshToken ?? account.accessToken : account.accessToken;
    const form: Record<string, string> = { token };
    if (revoke.style === 'form-token') {
      const result = await this.request(revoke.url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
      return result.status === 200;
    }
    const client = this.clientFor(config.id);
    if (!client) return false;
    if (config.id === 'x') form['token_type_hint'] = 'access_token';
    const result = await this.tokenPost({ ...config, tokenUrl: revoke.url }, client, form);
    return result.status === 200;
  }

  // ------------------------------------------------------------------ status

  async status(platform: SocialAccountId, options: { fresh?: boolean } = {}): Promise<SocialStatus> {
    const cached = this.statusCache.get(platform);
    if (!options.fresh && cached && this.now() - cached.checkedAt < STATUS_CACHE_MS) return cached;
    const result = await this.computeStatus(platform);
    this.statusCache.set(platform, result);
    return result;
  }

  private async computeStatus(platform: SocialAccountId): Promise<SocialStatus> {
    const checkedAt = this.now();
    const make = (state: SocialConnectionState, detail: string, extra: Partial<SocialStatus> = {}): SocialStatus => ({ platform, state, detail, checkedAt, ...extra });
    if (platform === 'telegram') {
      const envToken = Boolean(this.env.JARVIS_TELEGRAM_BOT_TOKEN?.trim());
      if (!this.file && !envToken) return make('not_configured', 'Configure the owner control token so JARVIS can store a Telegram bot token.');
      let token: string | undefined;
      try { token = this.telegramToken(); } catch { /* handled below */ }
      if (!token) {
        if (this.file) { try { this.load(); } catch { return make('error', 'The local secret store could not be read.'); } }
        return make('disconnected', 'No Telegram bot token is linked. Create a bot with @BotFather and connect its token.');
      }
      const me = await this.telegramGetMe(token);
      if (me.kind === 'ok') return make('connected', `Bot @${me.username} verified with Telegram.`);
      return make('error', me.kind === 'rejected' ? 'Telegram rejected the stored bot token (revoked or replaced); connect again.' : 'Could not reach Telegram to verify the bot.');
    }
    const config = OAUTH_PLATFORMS[platform];
    const redirectUri = this.redirectUri(platform);
    if (!this.file) return make('not_configured', 'Configure the owner control token so JARVIS can keep sign-in tokens in the local secret store.', { redirectUri });
    const client = this.clientFor(platform);
    if (!client) {
      return make('not_configured', `Supply ${config.envPrefix}_CLIENT_ID${config.secretRequired ? ` and ${config.envPrefix}_CLIENT_SECRET` : ''}. ${config.setupHint}`, { redirectUri });
    }
    const extra = { clientSource: client.source, redirectUri } as const;
    let account: StoredAccount;
    try {
      if (!this.load().accounts[platform]) return make('disconnected', `${config.name} is not linked. Start a connection to sign in on ${config.name}'s own page.`, extra);
      account = await this.freshAccount(platform);
    } catch (error) {
      if (error instanceof ReauthRequired) return make('error', `The ${config.name} sign-in expired or was revoked; connect again.`, extra);
      if (error instanceof SocialConnectError && error.status === 503) return make('not_configured', error.message, extra);
      return make('error', error instanceof SocialConnectError ? `Could not refresh the ${config.name} sign-in.` : 'The local secret store could not be read.', extra);
    }
    let verified = await this.verify(config, account);
    if (verified === 401 && account.refreshToken && config.refresh === 'standard') {
      try { verified = await this.verify(config, await this.freshAccount(platform, true)); } catch { verified = 401; }
    }
    if (verified === 200) return make('connected', `Verified with ${config.name}.`, extra);
    if (verified === 401) return make('error', `${config.name} rejected the stored sign-in (revoked or expired); connect again.`, extra);
    if (verified === 403) return make('error', `Signed in, but ${config.name} refused the check (app permissions, review status or API tier).`, extra);
    if (verified === 429) return make('error', `${config.name} rate-limited the check; the connection could not be verified right now.`, extra);
    return make('error', `Could not reach ${config.name} to verify the connection.`, extra);
  }

  private async verify(config: OAuthPlatform, account: StoredAccount): Promise<number> {
    try {
      const result = await this.request(config.verifyUrl, { method: 'GET', headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' } });
      return result.status === 200 || result.status === 401 || result.status === 403 || result.status === 429 ? result.status : 0;
    } catch {
      return 0;
    }
  }

  // ------------------------------------------------------------------ authenticated platform calls (operations)

  /** Scopes the platform reported as granted, or undefined when it does not report them (Facebook). */
  grantedScopes(platform: SocialPlatformId): string[] | undefined {
    let scope: string | undefined;
    try { scope = this.load().accounts[platform]?.scope; } catch { return undefined; }
    const list = scope?.split(/[\s,]+/).filter(Boolean);
    return list && list.length ? list : undefined;
  }

  /**
   * One authenticated call to a platform API with the stored token. A 401 on a platform with refresh tokens
   * triggers one forced refresh and one retry (makeInit is called again so a streamed body can be re-created).
   * Throws SocialAuthError when no usable sign-in exists; never puts the token in an error.
   * With `token`, that token (a Facebook Page token fetched for this call) is used as-is, without refresh.
   */
  async apiRequest(platform: SocialPlatformId, url: string, makeInit: () => RequestInit, options: { timeoutMs?: number; token?: string } = {}): Promise<ApiResult> {
    const config = OAUTH_PLATFORMS[platform];
    const send = (token: string) => {
      const init = makeInit();
      return this.request(url, { ...init, headers: { Accept: 'application/json', ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } }, options.timeoutMs);
    };
    if (options.token) return send(options.token);
    let account: StoredAccount;
    try {
      if (!this.load().accounts[platform]) throw new SocialAuthError(`${config.name} is not linked; connect it first.`, 'not_connected');
      account = await this.freshAccount(platform);
    } catch (error) {
      if (error instanceof SocialAuthError) throw error;
      this.statusCache.delete(platform);
      if (error instanceof ReauthRequired) throw new SocialAuthError(`The ${config.name} sign-in expired or was revoked; connect again.`, 'auth');
      throw new SocialAuthError(error instanceof SocialConnectError && error.status === 503 ? error.message : `The ${config.name} sign-in could not be loaded or refreshed.`, 'not_connected');
    }
    let result = await send(account.accessToken);
    if (result.status === 401 && config.refresh === 'standard' && account.refreshToken) {
      try { account = await this.freshAccount(platform, true); } catch {
        this.statusCache.delete(platform);
        throw new SocialAuthError(`${config.name} rejected the stored sign-in and it could not be refreshed; connect again.`, 'auth');
      }
      result = await send(account.accessToken);
    }
    if (result.status === 401) this.statusCache.delete(platform);
    return result;
  }

  // ------------------------------------------------------------------ HTTP

  private async request(url: string, init: RequestInit, timeoutMs = HTTP_TIMEOUT_MS): Promise<HttpResult> {
    // Errors never carry the URL (it can contain a bot token or client secret) or the response text.
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new SocialConnectError('The platform could not be reached.', 502);
    }
    const text = await response.text().catch(() => '');
    let body: unknown;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    return { status: response.status, body, headers: response.headers };
  }

  /** IntegrationHub adapters: live, verified status per platform and the policy-approved operations. */
  adapters(): IntegrationAdapter[] {
    return SOCIAL_ACCOUNT_IDS.map((id) => new SocialAccountAdapter(this, id));
  }
}

interface HttpResult { status: number; body: unknown; headers: Headers }

export class SocialAccountAdapter implements IntegrationAdapter {
  constructor(private readonly connector: SocialConnector, readonly id: SocialAccountId) {}

  async status(): Promise<IntegrationStatus> {
    try {
      const status = await this.connector.status(this.id);
      return { state: status.state, detail: status.detail, checkedAt: status.checkedAt };
    } catch {
      return { state: 'error', detail: 'Status check failed.', checkedAt: Date.now() };
    }
  }

  /** Runs one operation the PolicyGateway already authorized (and the owner approved, for publish/delete). */
  async execute(operation: string, parameters: Record<string, unknown> = {}): Promise<ExecutionResult> {
    return executeSocialOperation(this.connector, this.id, operation, parameters);
  }

  async close(): Promise<void> { /* no local resources */ }
}
