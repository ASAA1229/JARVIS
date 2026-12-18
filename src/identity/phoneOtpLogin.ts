/**
 * Owner sign-in by phone number + one-time code delivered over the linked WhatsApp account.
 *
 * Only the owner's registered number (JARVIS_OWNER_PHONE) can receive a code. Codes are 6 digits from a CSPRNG,
 * stored only as a salted SHA-256 hash, valid for 5 minutes, single-use, and locked after 5 wrong attempts.
 * Requests for any other number get the same answer as the owner's, so the endpoint does not reveal the number.
 * A successful verification only proves possession of the owner's WhatsApp: the caller then enrolls its own
 * device key, exactly like the owner-token sign-in, and stays signed in until it signs out or is revoked.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { whatsappConfigFromEnv, type WhatsAppConfig } from '../integrations/whatsapp/whatsappAdapter.js';

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 30_000;
export const OTP_MAX_SENDS_PER_WINDOW = 5;
export const OTP_SEND_WINDOW_MS = 60 * 60_000;

/** Digits only (country code first, no leading 0, 7 to 15 digits), or null when the input is not a phone number. */
export function normalizeOwnerPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^\+?[\d\s\-.()]{7,24}$/.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null;
  return digits;
}

export type OtpSender = (digits: string, text: string) => Promise<boolean>;

export type OtpRequestResult =
  | { status: 'sent' }
  | { status: 'ignored' }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'delivery_failed' };

export type OtpVerifyResult = { ok: true } | { ok: false; reason: 'invalid' | 'expired' | 'locked' | 'none' };

interface PendingCode { salt: Buffer; hash: Buffer; expiresAt: number; attempts: number }

export class PhoneOtpLogin {
  private pending: PendingCode | undefined;
  private sends: number[] = [];

  constructor(
    private readonly ownerPhone: string,
    private readonly send: OtpSender,
    private readonly now: () => number = Date.now,
  ) {
    if (!normalizeOwnerPhone(ownerPhone) || normalizeOwnerPhone(ownerPhone) !== ownerPhone) throw new Error('ownerPhone must be normalized digits');
  }

  /** Masked form for display, for example ******2446. */
  get maskedPhone(): string { return `${'*'.repeat(Math.max(0, this.ownerPhone.length - 4))}${this.ownerPhone.slice(-4)}`; }

  private matches(phone: string | null): boolean {
    if (!phone) return false;
    const a = Buffer.from(phone); const b = Buffer.from(this.ownerPhone);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async request(rawPhone: unknown): Promise<OtpRequestResult> {
    if (!this.matches(normalizeOwnerPhone(rawPhone))) return { status: 'ignored' };
    const at = this.now();
    this.sends = this.sends.filter((sent) => at - sent < OTP_SEND_WINDOW_MS);
    const last = this.sends[this.sends.length - 1];
    if (last !== undefined && at - last < OTP_RESEND_COOLDOWN_MS) return { status: 'rate_limited', retryAfterMs: OTP_RESEND_COOLDOWN_MS - (at - last) };
    if (this.sends.length >= OTP_MAX_SENDS_PER_WINDOW) return { status: 'rate_limited', retryAfterMs: OTP_SEND_WINDOW_MS - (at - this.sends[0]!) };
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = randomBytes(16);
    this.pending = { salt, hash: hashCode(salt, code), expiresAt: at + OTP_TTL_MS, attempts: 0 };
    this.sends.push(at);
    const text = `${code} is your JARVIS sign-in code. It expires in 5 minutes. Never share it with anyone; JARVIS will never ask for it.`;
    let delivered = false;
    try { delivered = await this.send(this.ownerPhone, text); } catch { delivered = false; }
    if (!delivered) { this.pending = undefined; return { status: 'delivery_failed' }; }
    return { status: 'sent' };
  }

  verify(rawPhone: unknown, rawCode: unknown): OtpVerifyResult {
    const pending = this.pending;
    if (!this.matches(normalizeOwnerPhone(rawPhone)) || !pending) return { ok: false, reason: 'none' };
    if (this.now() > pending.expiresAt) { this.pending = undefined; return { ok: false, reason: 'expired' }; }
    if (pending.attempts >= OTP_MAX_ATTEMPTS) { this.pending = undefined; return { ok: false, reason: 'locked' }; }
    pending.attempts += 1;
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!/^\d{6}$/.test(code) || !timingSafeEqual(hashCode(pending.salt, code), pending.hash)) {
      if (pending.attempts >= OTP_MAX_ATTEMPTS) { this.pending = undefined; return { ok: false, reason: 'locked' }; }
      return { ok: false, reason: 'invalid' };
    }
    this.pending = undefined;
    return { ok: true };
  }
}

function hashCode(salt: Buffer, code: string): Buffer {
  return createHash('sha256').update(salt).update(code).digest();
}

/** Delivers the code through the local, token-protected WhatsApp bridge (loopback only). */
export function whatsappOtpSender(config: WhatsAppConfig = whatsappConfigFromEnv(), fetchImpl: typeof fetch = fetch): OtpSender {
  return async (digits, text) => {
    if (!existsSync(config.tokenFile)) return false;
    const response = await fetchImpl(`http://127.0.0.1:${config.port}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jarvis-Bridge-Token': readFileSync(config.tokenFile, 'utf8').trim() },
      body: JSON.stringify({ recipient: digits, message: text }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return false;
    const result = await response.json().catch(() => ({})) as { success?: unknown };
    return result.success === true;
  };
}

/** Builds the login from JARVIS_OWNER_PHONE, or returns undefined when phone sign-in is not configured. */
export function phoneOtpLoginFromEnv(env: NodeJS.ProcessEnv = process.env, sender?: OtpSender): PhoneOtpLogin | undefined {
  const phone = normalizeOwnerPhone(env.JARVIS_OWNER_PHONE);
  return phone ? new PhoneOtpLogin(phone, sender ?? whatsappOtpSender(whatsappConfigFromEnv(env))) : undefined;
}
