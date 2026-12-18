import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { TelegramLoginError, TelegramUserLogin, type TelegramClientLike } from '../src/integrations/telegram/telegramUserLogin.js';

const OWNER_TOKEN = 'o'.repeat(48);
const ENV = { JARVIS_TELEGRAM_API_ID: '123456', JARVIS_TELEGRAM_API_HASH: '0123456789abcdef0123456789abcdef', JARVIS_OWNER_PHONE: '+91 93917 32446' };
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Fake Telegram: code 12345, optional two-step password "hunter2", sessions are "session-for-<phone>". */
function fakeTelegram(options: { twoStep?: boolean; revoked?: boolean } = {}) {
  const calls: string[] = [];
  const factory = (session: string): TelegramClientLike => {
    let signedInAs = session ? session.replace('session-for-', '') : '';
    let pendingPhone = '';
    let needsPassword = false;
    return {
      async connect() { calls.push('connect'); },
      async disconnect() { calls.push('disconnect'); },
      async sendCode(phone) { calls.push(`sendCode:${phone}`); pendingPhone = phone; return { phoneCodeHash: 'hash-1', viaApp: true }; },
      async signIn(phone, hash, code) {
        calls.push('signIn');
        if (hash !== 'hash-1' || phone !== pendingPhone || code !== '12345') throw Object.assign(new Error('x'), { errorMessage: 'PHONE_CODE_INVALID' });
        if (options.twoStep) { needsPassword = true; throw Object.assign(new Error('x'), { errorMessage: 'SESSION_PASSWORD_NEEDED' }); }
        signedInAs = phone;
      },
      async checkPassword(password) {
        calls.push('checkPassword');
        if (!needsPassword || password !== 'hunter2') throw Object.assign(new Error('x'), { errorMessage: 'PASSWORD_HASH_INVALID' });
        signedInAs = pendingPhone;
      },
      async getMe() {
        if (options.revoked) throw Object.assign(new Error('x'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
        if (!signedInAs) throw new Error('not signed in');
        return { id: '42', username: 'owner_handle', firstName: 'Owner' };
      },
      async logOut() { calls.push('logOut'); },
      sessionString() { return signedInAs ? `session-for-${signedInAs}` : ''; },
    };
  };
  return { factory, calls };
}

function setup(options: { twoStep?: boolean; revoked?: boolean; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-tg-'));
  dirs.push(dir);
  const storePath = join(dir, 'telegram-user.enc');
  let now = 1_000_000;
  const fake = fakeTelegram(options);
  const login = new TelegramUserLogin({ ownerControlToken: OWNER_TOKEN, env: options.env ?? ENV, storePath, clientFactory: fake.factory, now: () => now });
  return { login, storePath, calls: fake.calls, advance: (ms: number) => { now += ms; } };
}

test('without API credentials Telegram sign-in reports not_configured and refuses to start', async () => {
  const { login } = setup({ env: {} });
  assert.equal((await login.status()).state, 'not_configured');
  await assert.rejects(login.start('+919391732446'), (error: unknown) => error instanceof TelegramLoginError && error.status === 503);
  const noToken = new TelegramUserLogin({ env: ENV, storePath: join(tmpdir(), 'unused.enc') });
  assert.equal((await noToken.status()).state, 'not_configured');
});

test('phone + code signs in, stores only an encrypted session, and status is verified with getMe', async () => {
  const { login, storePath, calls } = setup();
  assert.equal((await login.status()).state, 'disconnected');
  assert.deepEqual(await login.start(''), { codeSent: true, via: 'telegram-app', expiresInSeconds: 300 });
  assert.ok(calls.includes('sendCode:+919391732446'), 'defaults to the owner phone');
  await assert.rejects(login.verify({ code: '99999' }), (error: unknown) => error instanceof TelegramLoginError && error.status === 401);
  assert.deepEqual(await login.verify({ code: '12 345' }), { connected: true, account: { username: 'owner_handle', firstName: 'Owner' } });
  assert.ok(existsSync(storePath));
  assert.doesNotMatch(readFileSync(storePath, 'utf8'), /session-for|919391732446/, 'the session is encrypted at rest');
  const status = await login.status();
  assert.equal(status.state, 'connected');
  assert.doesNotMatch(JSON.stringify(status), /session-for/);
  await assert.rejects(login.verify({ code: '12345' }), (error: unknown) => error instanceof TelegramLoginError && error.status === 409, 'the pending login is single use');
});

test('two-step verification asks for the password and rejects a wrong one', async () => {
  const { login } = setup({ twoStep: true });
  await login.start('+91 93917 32446');
  assert.deepEqual(await login.verify({ code: '12345' }), { passwordRequired: true });
  await assert.rejects(login.verify({ password: 'wrong' }), (error: unknown) => error instanceof TelegramLoginError && error.status === 401);
  assert.equal((await login.verify({ password: 'hunter2' }) as { connected: boolean }).connected, true);
});

test('codes expire, bad numbers are refused, and logout revokes and deletes the session', async () => {
  const h = setup();
  await assert.rejects(h.login.start('0123'), TelegramLoginError);
  await h.login.start('+919391732446');
  h.advance(5 * 60_000 + 1);
  await assert.rejects(h.login.verify({ code: '12345' }), (error: unknown) => error instanceof TelegramLoginError && error.status === 410);
  await h.login.start('+919391732446');
  await h.login.verify({ code: '12345' });
  assert.deepEqual(await h.login.logout(), { removed: true, revoked: true });
  assert.ok(h.calls.includes('logOut'));
  assert.equal(existsSync(h.storePath), false);
  assert.equal((await h.login.status()).state, 'disconnected');
  assert.deepEqual(await h.login.logout(), { removed: false, revoked: false });
});

test('a session ended on Telegram shows as disconnected, not connected', async () => {
  const signedIn = setup();
  await signedIn.login.start('+919391732446');
  await signedIn.login.verify({ code: '12345' });
  const revoked = new TelegramUserLogin({ ownerControlToken: OWNER_TOKEN, env: ENV, storePath: signedIn.storePath, clientFactory: fakeTelegram({ revoked: true }).factory });
  assert.equal((await revoked.status()).state, 'disconnected');
});
