/**
 * Telegram personal-account sign-in (MTProto user login, through GramJS): phone number -> login code sent by
 * Telegram (to the Telegram app, or by SMS) -> optional two-step-verification password.
 *
 * Needs the owner's own API credentials from my.telegram.org (JARVIS_TELEGRAM_API_ID and JARVIS_TELEGRAM_API_HASH).
 * The resulting session string is the account key: it lives only in the encrypted local secret store
 * (%LOCALAPPDATA%\JARVIS\secrets\telegram-user.enc, AES-256-GCM keyed from the owner control token) and is never
 * returned, logged or audited. Login codes and passwords are used once and never stored.
 */
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EncryptedJsonFile } from '../../memory/encryptedJsonFile.js';
import { normalizeOwnerPhone } from '../../identity/phoneOtpLogin.js';

type Env = Record<string, string | undefined>;

export const TELEGRAM_LOGIN_TTL_MS = 5 * 60_000;

/** The slice of a GramJS client this module uses (a fake in tests). */
export interface TelegramClientLike {
  connect(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  sendCode(phone: string): Promise<{ phoneCodeHash: string; viaApp: boolean }>;
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<void>;
  checkPassword(password: string): Promise<void>;
  getMe(): Promise<{ id: string; username?: string; firstName?: string }>;
  logOut(): Promise<void>;
  sessionString(): string;
}

export type TelegramClientFactory = (session: string, apiId: number, apiHash: string) => TelegramClientLike;

export class TelegramLoginError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); }
}

export type TelegramUserStatus =
  | { state: 'not_configured'; detail: string }
  | { state: 'disconnected'; detail: string }
  | { state: 'connected'; detail: string; account: { username?: string; firstName?: string } }
  | { state: 'error'; detail: string };

interface Pending { client: TelegramClientLike; phone: string; phoneCodeHash: string; expiresAt: number; awaitingPassword: boolean }

/** RPC error name from GramJS (errorMessage) or a plain error. */
function rpcError(error: unknown): string {
  const record = error as { errorMessage?: unknown; message?: unknown };
  return String(record?.errorMessage ?? record?.message ?? '');
}

export function defaultTelegramSessionPath(env: Env = process.env): string {
  return env.JARVIS_TELEGRAM_SESSION_STORE || join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'JARVIS', 'secrets', 'telegram-user.enc');
}

/** GramJS-backed client, loaded lazily so JARVIS starts without touching the network or the library. */
export const gramjsClientFactory: TelegramClientFactory = (session, apiId, apiHash) => {
  let real: import('telegram').TelegramClient | undefined;
  let stringSession: import('telegram/sessions/index.js').StringSession | undefined;
  let api: typeof import('telegram').Api;
  const client = async () => {
    if (!real) {
      const telegram = await import('telegram');
      const sessions = await import('telegram/sessions/index.js');
      api = telegram.Api;
      stringSession = new sessions.StringSession(session);
      const { Logger, LogLevel } = await import('telegram/extensions/Logger.js');
      // Quiet from construction on: GramJS otherwise prints a banner and connection details to stdout.
      real = new telegram.TelegramClient(stringSession, apiId, apiHash, { connectionRetries: 2, useWSS: false, baseLogger: new Logger(LogLevel.NONE) });
    }
    return real;
  };
  return {
    async connect() { return (await client()).connect(); },
    async disconnect() { return real?.disconnect(); },
    async sendCode(phone) {
      const result = await (await client()).sendCode({ apiId, apiHash }, phone);
      return { phoneCodeHash: result.phoneCodeHash, viaApp: result.isCodeViaApp };
    },
    async signIn(phone, phoneCodeHash, code) {
      const result = await (await client()).invoke(new api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }));
      if (result instanceof api.auth.AuthorizationSignUpRequired) throw Object.assign(new Error('PHONE_NUMBER_UNOCCUPIED'), { errorMessage: 'PHONE_NUMBER_UNOCCUPIED' });
    },
    async checkPassword(password) {
      const c = await client();
      const { computeCheck } = await import('telegram/Password.js');
      const srp = await c.invoke(new api.account.GetPassword());
      await c.invoke(new api.auth.CheckPassword({ password: await computeCheck(srp, password) }));
    },
    async getMe() {
      const me = await (await client()).getMe() as { id: { toString(): string }; username?: string; firstName?: string };
      return { id: me.id.toString(), ...(me.username ? { username: me.username } : {}), ...(me.firstName ? { firstName: me.firstName } : {}) };
    },
    async logOut() { await (await client()).invoke(new api.auth.LogOut()); },
    sessionString() { return stringSession ? String(stringSession.save()) : session; },
  };
};

export interface TelegramUserLoginOptions {
  ownerControlToken?: string;
  env?: Env;
  storePath?: string;
  clientFactory?: TelegramClientFactory;
  now?: () => number;
}

export class TelegramUserLogin {
  private readonly env: Env;
  private readonly store: EncryptedJsonFile<{ session: string; savedAt: number }> | undefined;
  private readonly factory: TelegramClientFactory;
  private readonly now: () => number;
  private pending: Pending | undefined;

  constructor(options: TelegramUserLoginOptions = {}) {
    this.env = options.env ?? process.env;
    this.factory = options.clientFactory ?? gramjsClientFactory;
    this.now = options.now ?? Date.now;
    const token = options.ownerControlToken;
    this.store = token && token.length >= 32
      ? new EncryptedJsonFile(options.storePath ?? defaultTelegramSessionPath(this.env), token, 'jarvis-telegram-user-session-v1')
      : undefined;
  }

  private credentials(): { apiId: number; apiHash: string } | undefined {
    const apiId = Number(this.env.JARVIS_TELEGRAM_API_ID);
    const apiHash = (this.env.JARVIS_TELEGRAM_API_HASH ?? '').trim();
    return Number.isSafeInteger(apiId) && apiId > 0 && /^[a-f0-9]{32}$/i.test(apiHash) ? { apiId, apiHash } : undefined;
  }

  private savedSession(): string | undefined {
    try { return this.store?.read()?.session; } catch { return undefined; }
  }

  private async dropPending(): Promise<void> {
    const pending = this.pending;
    this.pending = undefined;
    await pending?.client.disconnect().catch(() => undefined);
  }

  async status(): Promise<TelegramUserStatus> {
    const creds = this.credentials();
    if (!this.store) return { state: 'not_configured', detail: 'The owner control token is not configured, so the session cannot be stored.' };
    if (!creds) return { state: 'not_configured', detail: 'Set JARVIS_TELEGRAM_API_ID and JARVIS_TELEGRAM_API_HASH (from my.telegram.org > API development tools).' };
    const session = this.savedSession();
    if (!session) return { state: 'disconnected', detail: 'Not signed in. Sign in with your phone number and the code Telegram sends you.' };
    const client = this.factory(session, creds.apiId, creds.apiHash);
    try {
      await client.connect();
      const me = await client.getMe();
      return { state: 'connected', detail: 'Signed in to Telegram (verified with getMe).', account: { ...(me.username ? { username: me.username } : {}), ...(me.firstName ? { firstName: me.firstName } : {}) } };
    } catch (error) {
      const name = rpcError(error);
      if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(name)) {
        return { state: 'disconnected', detail: 'Telegram ended this session (signed out elsewhere). Sign in again.' };
      }
      return { state: 'error', detail: 'Could not reach Telegram to verify the session.' };
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }

  /** Step 1: Telegram sends a login code to the Telegram app on the owner's phone (or by SMS). */
  async start(rawPhone: unknown): Promise<{ codeSent: true; via: 'telegram-app' | 'sms'; expiresInSeconds: number }> {
    const creds = this.credentials();
    if (!this.store || !creds) throw new TelegramLoginError('Telegram sign-in is not configured (JARVIS_TELEGRAM_API_ID / JARVIS_TELEGRAM_API_HASH).', 503, 'NOT_CONFIGURED');
    const phone = normalizeOwnerPhone(typeof rawPhone === 'string' && rawPhone.trim() ? rawPhone : this.env.JARVIS_OWNER_PHONE);
    if (!phone) throw new TelegramLoginError('Enter the phone number with country code, for example +91 98765 43210.');
    await this.dropPending();
    const client = this.factory('', creds.apiId, creds.apiHash);
    try {
      await client.connect();
      const sent = await client.sendCode(`+${phone}`);
      this.pending = { client, phone: `+${phone}`, phoneCodeHash: sent.phoneCodeHash, expiresAt: this.now() + TELEGRAM_LOGIN_TTL_MS, awaitingPassword: false };
      return { codeSent: true, via: sent.viaApp ? 'telegram-app' : 'sms', expiresInSeconds: TELEGRAM_LOGIN_TTL_MS / 1000 };
    } catch (error) {
      await client.disconnect().catch(() => undefined);
      const name = rpcError(error);
      if (/PHONE_NUMBER_INVALID|PHONE_NUMBER_BANNED/.test(name)) throw new TelegramLoginError('Telegram does not accept that phone number.');
      if (/FLOOD_WAIT/.test(name)) throw new TelegramLoginError('Telegram asked to wait before sending another code. Try again later.', 429);
      if (/API_ID_INVALID/.test(name)) throw new TelegramLoginError('Telegram rejected the API id/hash. Check JARVIS_TELEGRAM_API_ID and JARVIS_TELEGRAM_API_HASH.', 503);
      throw new TelegramLoginError('Could not reach Telegram to send the code.', 502);
    }
  }

  /** Step 2: the login code; if the account has two-step verification, step 3 sends the password. */
  async verify(input: { code?: unknown; password?: unknown }): Promise<{ connected: true; account: { username?: string; firstName?: string } } | { passwordRequired: true }> {
    const pending = this.pending;
    if (!pending) throw new TelegramLoginError('Request a code first.', 409);
    if (this.now() > pending.expiresAt) { await this.dropPending(); throw new TelegramLoginError('The code has expired; request a new one.', 410); }
    try {
      if (!pending.awaitingPassword) {
        const code = typeof input.code === 'string' ? input.code.replace(/\D/g, '') : '';
        if (!/^\d{5,6}$/.test(code)) throw new TelegramLoginError('Enter the 5- or 6-digit code from Telegram.');
        try {
          await pending.client.signIn(pending.phone, pending.phoneCodeHash, code);
        } catch (error) {
          if (rpcError(error) !== 'SESSION_PASSWORD_NEEDED') throw error;
          pending.awaitingPassword = true;
          if (typeof input.password !== 'string' || !input.password) return { passwordRequired: true };
        }
      }
      if (pending.awaitingPassword) {
        if (typeof input.password !== 'string' || !input.password) return { passwordRequired: true };
        await pending.client.checkPassword(input.password);
      }
      const me = await pending.client.getMe();
      this.store!.write({ session: pending.client.sessionString(), savedAt: this.now() });
      await this.dropPending();
      return { connected: true, account: { ...(me.username ? { username: me.username } : {}), ...(me.firstName ? { firstName: me.firstName } : {}) } };
    } catch (error) {
      if (error instanceof TelegramLoginError) throw error;
      const name = rpcError(error);
      if (/PHONE_CODE_INVALID/.test(name)) throw new TelegramLoginError('That code is not correct.', 401);
      if (/PASSWORD_HASH_INVALID/.test(name)) throw new TelegramLoginError('That two-step verification password is not correct.', 401);
      if (/PHONE_CODE_EXPIRED/.test(name)) { await this.dropPending(); throw new TelegramLoginError('The code has expired; request a new one.', 410); }
      if (/FLOOD_WAIT/.test(name)) throw new TelegramLoginError('Too many attempts; Telegram asked to wait. Try again later.', 429);
      if (/PHONE_NUMBER_UNOCCUPIED/.test(name)) { await this.dropPending(); throw new TelegramLoginError('No Telegram account uses that number.'); }
      throw new TelegramLoginError('Telegram sign-in failed.', 502);
    }
  }

  /** Signs the session out on Telegram's side (best effort) and always deletes the local copy. */
  async logout(): Promise<{ removed: boolean; revoked: boolean }> {
    await this.dropPending();
    const session = this.savedSession();
    if (!session || !this.store) return { removed: false, revoked: false };
    let revoked = false;
    const creds = this.credentials();
    if (creds) {
      const client = this.factory(session, creds.apiId, creds.apiHash);
      try { await client.connect(); await client.logOut(); revoked = true; } catch { revoked = false; } finally { await client.disconnect().catch(() => undefined); }
    }
    rmSync(this.store.path, { force: true });
    return { removed: true, revoked };
  }
}
