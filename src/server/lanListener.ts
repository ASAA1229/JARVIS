import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import type { IncomingMessage } from 'node:http';

/**
 * Optional HTTPS listener on the laptop's private LAN address, for the JARVIS companion phone app.
 *
 * The main listener stays loopback-only. This second listener is native TLS (not a proxy), so the
 * request socket keeps the phone's real address: every host-only check (owner login, owner recovery,
 * phone OTP without JARVIS_PHONE_OTP_ALLOW_LAN) still sees a non-loopback client and refuses it.
 * On top of that the LAN listener only serves the device API the companion app uses (signed
 * requests), only to private-network clients, and only for its own Host name.
 *
 * Off unless JARVIS_LAN_HOST is set. Enabling it requires a private IPv4 address and TLS files.
 */
export interface LanListenerConfig {
  host: string;
  port: number;
  tls: { cert: Buffer; key: Buffer };
}

export const DEFAULT_LAN_PORT = 3443;

/** Exact device-API paths the companion app calls, plus the phone sign-in and a liveness probe. */
export const LAN_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/api/health',
  '/api/enrollment/exchange', '/api/enrollment/status', '/api/enrollment/details',
  '/api/session', '/api/request', '/api/stop', '/api/tasks', '/api/task/cancel', '/api/task/pause', '/api/task/resume',
  '/api/approval/approve', '/api/approval/reject',
  '/api/devices', '/api/events', '/api/notifications',
  '/api/memory', '/api/memory/manager', '/api/memory/candidates/decide',
  '/api/android/commands/create', '/api/android/commands/next', '/api/android/commands/result', '/api/android/commands/results',
  '/api/sync/capabilities', '/api/sync/overview', '/api/sync/pull', '/api/sync/push',
  '/api/sync/commands/decide', '/api/sync/conflicts/resolve',
  '/api/peers', '/api/peers/pair/confirm',
  '/api/voice/wake-session',
  // Still refused on the LAN unless JARVIS_PHONE_OTP_ALLOW_LAN=true (checked by the route itself).
  '/api/owner/login/phone/request', '/api/owner/login/phone/verify',
]);

/**
 * The HUD (wake word, voice, chat, panels) for the phone app's built-in browser view. Static files only;
 * the page signs its API calls with the phone's enrolled key through the app (see deviceCrypto.js).
 */
const LAN_HUD_STATIC_EXACT: ReadonlySet<string> = new Set(['/', '/index.html', '/hud', '/hud/index.html', '/studio', '/deviceCrypto.js', '/favicon.ico']);
const LAN_HUD_STATIC_PREFIXES = ['/hud/', '/gesture/', '/studio/'];
/** Read-only status the HUD fetches before it has a session. */
const LAN_UNSIGNED_STATUS: ReadonlySet<string> = new Set(['/api/status', '/api/voice/status']);
/**
 * Never reachable from the LAN, signed or not: the separate password Studio service, host-only owner
 * controls, enrollment management (create/approve/reject), device revocation and authenticator setup
 * stay on the laptop. The owner Studio (/studio, /api/studio) is reachable with a live signed session;
 * its routes require the owner permission themselves.
 * (Allowlisted entries above, e.g. /api/enrollment/exchange, are matched before this.)
 */
function isLanNeverPath(pathname: string): boolean {
  return pathname === '/api/standalone-studio' || pathname.startsWith('/api/standalone-studio/')
    || ['/api/owner/', '/api/enrollment/', '/api/device/'].some((prefix) => pathname.startsWith(prefix))
    || (pathname.startsWith('/api/security/') && pathname !== '/api/security/totp/status');
}

/** GET of the phone HUD's static files or its unsigned read-only status (shared with the public edge listener). */
export function isPhoneHudGet(method: string, pathname: string): boolean {
  if (method !== 'GET') return false;
  return LAN_HUD_STATIC_EXACT.has(pathname) || LAN_HUD_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    || LAN_UNSIGNED_STATUS.has(pathname);
}

export function isSignedApiRequest(req: IncomingMessage, sessionIsLive: (sessionId: string) => boolean): boolean {
  const session = req.headers['x-session-id'];
  const signature = req.headers['x-request-signature'];
  return typeof session === 'string' && session.length > 0 && typeof signature === 'string' && signature.length > 0
    && sessionIsLive(session);
}

/** RFC 1918 private IPv4 (10/8, 172.16/12, 192.168/16). Accepts the IPv4-mapped IPv6 form. */
export function isPrivateIPv4(address: string | undefined): boolean {
  const a = (address ?? '').replace(/^::ffff:/i, '');
  if (!isIPv4(a)) return false;
  const [x, y] = a.split('.').map(Number);
  return x === 10 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31);
}

function readPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_LAN_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('JARVIS_LAN_PORT must be an integer from 1 to 65535.');
  return port;
}

/** Reads the LAN listener settings; undefined when JARVIS_LAN_HOST is not set. Throws on unsafe settings. */
export function readLanListenerConfig(env: NodeJS.ProcessEnv, mainPort: number): LanListenerConfig | undefined {
  const host = env.JARVIS_LAN_HOST?.trim();
  if (!host) return undefined;
  if (!isPrivateIPv4(host)) {
    throw new Error('JARVIS_LAN_HOST must be this computer\'s private IPv4 address (10.x, 172.16-31.x or 192.168.x); 0.0.0.0 and public addresses are refused.');
  }
  const port = readPort(env.JARVIS_LAN_PORT);
  if (port === mainPort) throw new Error('JARVIS_LAN_PORT must differ from PORT.');
  const certPath = env.JARVIS_LAN_TLS_CERT?.trim();
  const keyPath = env.JARVIS_LAN_TLS_KEY?.trim();
  if (!certPath || !keyPath) throw new Error('JARVIS_LAN_HOST requires JARVIS_LAN_TLS_CERT and JARVIS_LAN_TLS_KEY (the LAN listener is HTTPS only).');
  return { host, port, tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) } };
}

export interface LanRejection { status: number; error: string }

/** Decides whether a request that arrived on the LAN listener may reach the shared request handler. */
/**
 * `sessionIsLive` gates the general signed-API rule: only a request naming a live device session (a secret
 * issued after a signed device handshake) gets past the listener; each route still verifies the signature.
 */
export function checkLanRequest(req: IncomingMessage, config: LanListenerConfig, sessionIsLive: (sessionId: string) => boolean = () => false): LanRejection | null {
  if (!isPrivateIPv4(req.socket.remoteAddress)) return { status: 403, error: 'Only private-network clients may use the LAN listener' };
  const host = (req.headers.host ?? '').toLowerCase();
  const expected = new Set([`${config.host}:${config.port}`]);
  if (config.port === 443) expected.add(config.host);
  if (!expected.has(host)) return { status: 403, error: 'Host not allowed' };
  let pathname: string;
  try {
    pathname = new URL(req.url || '/', 'https://lan.invalid').pathname;
  } catch {
    return { status: 400, error: 'Bad request' };
  }
  if (LAN_ALLOWED_PATHS.has(pathname)) return null;
  const method = (req.method || 'GET').toUpperCase();
  if (isPhoneHudGet(method, pathname)) return null;
  // Any other device API call must carry a device signature; the shared handler verifies it.
  if (pathname.startsWith('/api/') && !isLanNeverPath(pathname) && isSignedApiRequest(req, sessionIsLive)) return null;
  return { status: 404, error: 'Not available on the LAN listener' };
}
