import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS, PhoneOtpLogin, normalizeOwnerPhone, phoneOtpLoginFromEnv, whatsappOtpSender,
} from '../src/identity/phoneOtpLogin.js';

const OWNER = '919391732446';

function harness(deliver = true) {
  let now = 1_000_000;
  const sent: Array<{ to: string; text: string }> = [];
  const login = new PhoneOtpLogin(OWNER, async (to, text) => { sent.push({ to, text }); return deliver; }, () => now);
  const code = () => /\b(\d{6})\b/.exec(sent[sent.length - 1]!.text)![1]!;
  return { login, sent, code, advance: (ms: number) => { now += ms; } };
}

test('normalizeOwnerPhone accepts international numbers and rejects everything else', () => {
  assert.equal(normalizeOwnerPhone('+91 93917 32446'), OWNER);
  assert.equal(normalizeOwnerPhone('91-9391-732446'), OWNER);
  assert.equal(normalizeOwnerPhone('09391732446'), null);
  assert.equal(normalizeOwnerPhone('12345'), null);
  assert.equal(normalizeOwnerPhone('+91 abc 32446'), null);
  assert.equal(normalizeOwnerPhone(919391732446), null);
});

test('only the owner number receives a code, and the code signs in exactly once', async () => {
  const { login, sent, code } = harness();
  assert.deepEqual(await login.request('+15550001111'), { status: 'ignored' });
  assert.equal(sent.length, 0);
  assert.deepEqual(await login.request('+91 93917 32446'), { status: 'sent' });
  assert.equal(sent[0]!.to, OWNER);
  assert.match(sent[0]!.text, /^\d{6} is your JARVIS sign-in code/);
  assert.deepEqual(login.verify('+15550001111', code()), { ok: false, reason: 'none' });
  assert.deepEqual(login.verify(OWNER, code()), { ok: true });
  assert.deepEqual(login.verify(OWNER, code()), { ok: false, reason: 'none' }, 'single use');
});

test('codes expire, lock after too many wrong attempts, and resends are rate limited', async () => {
  const h = harness();
  await h.login.request(OWNER);
  assert.equal((await h.login.request(OWNER)).status, 'rate_limited');
  h.advance(OTP_TTL_MS + 1);
  assert.deepEqual(h.login.verify(OWNER, h.code()), { ok: false, reason: 'expired' });

  h.advance(OTP_RESEND_COOLDOWN_MS);
  await h.login.request(OWNER);
  const good = h.code();
  const wrong = good === '000000' ? '111111' : '000000';
  for (let i = 1; i < OTP_MAX_ATTEMPTS; i += 1) assert.deepEqual(h.login.verify(OWNER, wrong), { ok: false, reason: 'invalid' });
  assert.deepEqual(h.login.verify(OWNER, wrong), { ok: false, reason: 'locked' });
  assert.deepEqual(h.login.verify(OWNER, good), { ok: false, reason: 'none' }, 'a locked code cannot be used even when correct');
  assert.deepEqual(h.login.verify(OWNER, 'abc'), { ok: false, reason: 'none' });
});

test('a failed delivery leaves no usable code', async () => {
  const h = harness(false);
  assert.deepEqual(await h.login.request(OWNER), { status: 'delivery_failed' });
  assert.deepEqual(h.login.verify(OWNER, h.code()), { ok: false, reason: 'none' });
});

test('phone sign-in is off unless JARVIS_OWNER_PHONE is a valid number', () => {
  assert.equal(phoneOtpLoginFromEnv({}), undefined);
  assert.equal(phoneOtpLoginFromEnv({ JARVIS_OWNER_PHONE: 'not a number' }), undefined);
  assert.equal(phoneOtpLoginFromEnv({ JARVIS_OWNER_PHONE: '+91 93917 32446' }, async () => true)?.maskedPhone, '********2446');
});

test('the WhatsApp sender posts to the loopback bridge with its token and reports the bridge result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-otp-'));
  try {
    const tokenFile = join(dir, 'bridge.token');
    writeFileSync(tokenFile, 'bridge-secret\n');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = (ok: boolean) => (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ success: ok }), { status: ok ? 200 : 500 });
    }) as unknown as typeof fetch;
    const config = { tokenFile, port: 38080 } as Parameters<typeof whatsappOtpSender>[0];
    assert.equal(await whatsappOtpSender(config, fake(true))(OWNER, 'hi'), true);
    assert.equal(calls[0]!.url, 'http://127.0.0.1:38080/api/send');
    assert.equal((calls[0]!.init.headers as Record<string, string>)['X-Jarvis-Bridge-Token'], 'bridge-secret');
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { recipient: OWNER, message: 'hi' });
    assert.equal(await whatsappOtpSender(config, fake(false))(OWNER, 'hi'), false);
    assert.equal(await whatsappOtpSender({ ...config, tokenFile: join(dir, 'missing') }, fake(true))(OWNER, 'hi'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
