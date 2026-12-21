import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { SSO_CALLBACK_PATH, SSO_LOGIN_PATH } from '../identity/ssoOidc.js';
import { isPhoneHudGet, isSignedApiRequest, LAN_ALLOWED_PATHS } from './lanListener.js';

/**
 * Optional plain-HTTP listener for a TLS-terminating reverse proxy (the cloud VM deployment:
 * Caddy on the docker network `asaa-edge` serves https://jarvis.<ip>.sslip.io and forwards here).
 *
 * The main listener stays loopback-only and keeps every host-only route (owner login, owner
 * recovery, owner-token bootstrap enrollment). On this listener:
 *  - only the configured proxies may connect (JARVIS_TRUSTED_PROXIES); anyone else gets 403, so
 *    X-Forwarded-* headers are believed only when the socket really is the proxy;
 *  - the proxy must say the client used HTTPS (X-Forwarded-Proto) and the Host must be the public host;
 *  - the request socket is the proxy, never loopback, so host-only checks keep refusing;
 *  - routes are the phone device API, the HUD/companion pages, signed-session API calls and the
 *    challenge-gated enrollment/SSO steps; owner-token routes are never reachable.
 *
 * Off unless JARVIS_EDGE_PORT is set. Requires JARVIS_PUBLIC_URL and JARVIS_TRUSTED_PROXIES.
 */
export interface EdgeListenerConfig {
  /** Bind address (default 127.0.0.1; non-loopback only inside a container). Never published to the internet directly. */
  host: string;
  port: number;
  /** Public HTTPS origin served by the proxy, e.g. https://jarvis.203-0-113-5.sslip.io (no trailing slash). */
  publicUrl: string;
  /** Lower-case Host header value the proxy forwards (host[:port] of publicUrl). */
  publicHost: string;
  trustedProxies: TrustedProxies;
}

/**
 * Extra paths the edge serves besides the LAN device API: the browser companion page and its assets,
 * the redeem step of a challenge the owner already issued (owner-token CLI on the server or SSO), and
 * the SSO start/callback. Each is gated by its own single-use secret or by the identity provider.
 */
export const EDGE_EXTRA_PATHS: ReadonlySet<string> = new Set([
  '/companion', '/companion/index.html', '/style.css', '/app.js',
  '/api/enrollment/redeem',
  '/api/sso/status', SSO_LOGIN_PATH, SSO_CALLBACK_PATH,
]);

/**
 * Never routable through the edge, even with a signed session: owner-token routes (login, recovery,
 * bootstrap challenge) stay host-only, and the password Studio service is a separate loopback service.
 * The phone-OTP routes are allowlisted but refuse themselves (no native TLS socket on this listener).
 */
export function isEdgeNeverPath(pathname: string): boolean {
  if (LAN_ALLOWED_PATHS.has(pathname)) return false;
  return pathname === '/api/standalone-studio' || pathname.startsWith('/api/standalone-studio/')
    || pathname.startsWith('/api/owner/')
    || pathname === '/api/enrollment/challenge';
}

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The proxies allowed to connect: fixed IPs/CIDRs plus docker service names re-resolved periodically. */
export class TrustedProxies {
  private readonly fixed = new BlockList();
  private resolved = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private lastOnDemand = Number.NEGATIVE_INFINITY;

  constructor(readonly entries: readonly string[], readonly hostnames: readonly string[],
    private readonly resolver: (name: string) => Promise<string[]> = defaultResolver) {
    for (const entry of entries) {
      const [address, prefix] = entry.split('/');
      const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
      if (prefix === undefined) this.fixed.addAddress(address, family);
      else this.fixed.addSubnet(address, Number(prefix), family);
    }
  }

  /** Resolve the hostnames now and keep refreshing them (container IPs change on restart). */
  async start(refreshMs = 30_000): Promise<void> {
    await this.refresh();
    if (this.hostnames.length && !this.timer) {
      this.timer = setInterval(() => { void this.refresh(); }, refreshMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async refresh(): Promise<void> {
    if (!this.hostnames.length) return;
    const next = new Set<string>();
    let anyResolved = false;
    for (const name of this.hostnames) {
      try {
        for (const address of await this.resolver(name)) next.add(normalizeAddress(address));
        anyResolved = true;
      } catch (error) {
        // The name no longer exists (the proxy container is gone): forget its addresses, because docker hands a
        // freed IP to the next container that starts. Any other failure (timeout, EAI_AGAIN) keeps the last known ones.
        if ((error as NodeJS.ErrnoException)?.code === 'ENOTFOUND') anyResolved = true;
      }
    }
    // A DNS hiccup must not drop every trusted proxy (the edge would go dark), nor keep stale ones forever.
    if (anyResolved) this.resolved = next;
  }

  /**
   * Like has(), but when the address is unknown and service names are configured, re-resolves them
   * first (at most once per minIntervalMs). A proxy container that started or restarted after JARVIS
   * gets a new IP; without this it would be refused until the next periodic refresh.
   */
  async hasOrRefresh(address: string | undefined, minIntervalMs = 2_000, now: () => number = Date.now): Promise<boolean> {
    if (this.has(address) || !this.hostnames.length || !isIP(normalizeAddress(address ?? ''))) return this.has(address);
    if (!this.inFlight && now() - this.lastOnDemand >= minIntervalMs) {
      this.lastOnDemand = now();
      this.inFlight = this.refresh().finally(() => { this.inFlight = undefined; });
    }
    if (this.inFlight) await this.inFlight;
    return this.has(address);
  }

  has(address: string | undefined): boolean {
    const normalized = normalizeAddress(address ?? '');
    const family = isIP(normalized);
    if (!family) return false;
    return this.resolved.has(normalized) || this.fixed.check(normalized, family === 6 ? 'ipv6' : 'ipv4');
  }
}

async function defaultResolver(name: string): Promise<string[]> {
  return (await lookup(name, { all: true })).map((entry) => entry.address);
}

/** Strips the IPv4-mapped IPv6 prefix so 172.18.0.3 and ::ffff:172.18.0.3 compare equal. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(trimmed);
  return mapped ? mapped[1] : trimmed;
}

/** Parses JARVIS_TRUSTED_PROXIES: IPs, CIDRs and single-label docker service names, comma separated. */
export function parseTrustedProxies(raw: string | undefined): { entries: string[]; hostnames: string[] } {
  const items = (raw ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (!items.length) throw new Error('JARVIS_TRUSTED_PROXIES must list the reverse proxy (IP, CIDR or docker service name) when JARVIS_EDGE_PORT is set.');
  const entries: string[] = [];
  const hostnames: string[] = [];
  for (const item of items) {
    const [address, prefix, extra] = item.split('/');
    const family = isIP(address);
    if (family && extra === undefined) {
      if (prefix !== undefined) {
        const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN;
        // Refuse "everyone" style ranges: trusting them would let any client spoof X-Forwarded-*.
        const min = family === 4 ? 8 : 16;
        const max = family === 4 ? 32 : 128;
        if (!Number.isInteger(bits) || bits < min || bits > max) {
          throw new Error(`JARVIS_TRUSTED_PROXIES entry ${item} must use a prefix from /${min} to /${max}.`);
        }
      }
      entries.push(item);
    } else if (prefix === undefined && HOSTNAME_LABEL.test(item)) {
      // Only single-label names (docker service names on the private network), never public DNS names.
      hostnames.push(item);
    } else {
      throw new Error(`JARVIS_TRUSTED_PROXIES entry ${item} is not an IP address, CIDR or docker service name.`);
    }
  }
  return { entries, hostnames };
}

/** Parses JARVIS_PUBLIC_URL: an https origin only (no path, query, fragment or credentials). */
export function parsePublicUrl(raw: string | undefined): { origin: string; host: string } {
  const value = raw?.trim();
  if (!value) throw new Error('JARVIS_PUBLIC_URL must be set to the public https:// address when JARVIS_EDGE_PORT is set.');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('JARVIS_PUBLIC_URL must be an absolute https:// URL.'); }
  if (url.protocol !== 'https:') throw new Error('JARVIS_PUBLIC_URL must use https:// (the proxy terminates TLS).');
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('JARVIS_PUBLIC_URL must be an origin only, e.g. https://jarvis.203-0-113-5.sslip.io');
  }
  return { origin: url.origin, host: url.host.toLowerCase() };
}

function readPort(raw: string): number {
  const value = raw.trim();
  const port = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('JARVIS_EDGE_PORT must be an integer from 1 to 65535.');
  return port;
}

/**
 * True inside a Docker/Podman container. There, a non-loopback bind is reachable only on the container's
 * own networks (compose publishes no port); on a laptop or bare VM it would face every network the host is on.
 */
export function runningInContainer(exists: (path: string) => boolean = existsSync): boolean {
  return exists('/.dockerenv') || exists('/run/.containerenv');
}

function isLoopbackAddress(host: string): boolean {
  const normalized = normalizeAddress(host);
  return normalized === '::1' || (isIP(normalized) === 4 && normalized.startsWith('127.'));
}

/** Reads the edge listener settings; undefined when JARVIS_EDGE_PORT is not set. Throws on unsafe settings. */
export function readEdgeListenerConfig(env: NodeJS.ProcessEnv, mainPort: number, otherPorts: number[] = [],
  resolver?: (name: string) => Promise<string[]>, inContainer: boolean = runningInContainer()): EdgeListenerConfig | undefined {
  const rawPort = env.JARVIS_EDGE_PORT?.trim();
  if (!rawPort) return undefined;
  const port = readPort(rawPort);
  if (port === mainPort || otherPorts.includes(port)) throw new Error('JARVIS_EDGE_PORT must differ from PORT and JARVIS_LAN_PORT.');
  // Loopback unless set: a proxy on the same host (laptop Caddy) needs nothing more. The cloud compose file sets
  // 0.0.0.0 explicitly so Caddy can reach the container over the private docker network.
  const host = env.JARVIS_EDGE_HOST?.trim() || '127.0.0.1';
  if (!isIP(host)) throw new Error('JARVIS_EDGE_HOST must be an IP address to bind (default 127.0.0.1).');
  if (!isLoopbackAddress(host) && !inContainer) {
    throw new Error('JARVIS_EDGE_HOST may be a non-loopback address only inside a container (deploy/oracle). '
      + 'On this machine, keep the default 127.0.0.1 and run the TLS proxy on the same host.');
  }
  const { origin, host: publicHost } = parsePublicUrl(env.JARVIS_PUBLIC_URL);
  const { entries, hostnames } = parseTrustedProxies(env.JARVIS_TRUSTED_PROXIES);
  return { host, port, publicUrl: origin, publicHost, trustedProxies: new TrustedProxies(entries, hostnames, resolver) };
}

/** Last value of a possibly repeated/comma-joined header (the one the nearest proxy wrote). */
function lastHeaderValue(value: string | string[] | undefined): string | undefined {
  const joined = Array.isArray(value) ? value.join(',') : value;
  if (joined === undefined) return undefined;
  const parts = joined.split(',').map((part) => part.trim()).filter(Boolean);
  return parts.at(-1);
}

/**
 * The original client address from X-Forwarded-For, read right to left and skipping trusted proxies.
 * Only meaningful for a request whose socket is a trusted proxy; falls back to the socket address.
 */
export function edgeClientAddress(req: IncomingMessage, trusted: Pick<TrustedProxies, 'has'>): string {
  const socketAddress = normalizeAddress(req.socket.remoteAddress ?? '');
  if (!trusted.has(socketAddress)) return socketAddress;
  const header = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((hop) => normalizeAddress(hop)).filter(Boolean);
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = hops[index];
    if (!isIP(hop)) return socketAddress;
    if (!trusted.has(hop)) return hop;
  }
  return socketAddress;
}

export interface EdgeRejection { status: number; error: string }

/** Decides whether a request that arrived on the edge listener may reach the shared request handler. */
export function checkEdgeRequest(req: IncomingMessage, config: Pick<EdgeListenerConfig, 'publicHost' | 'trustedProxies'>,
  sessionIsLive: (sessionId: string) => boolean = () => false): EdgeRejection | null {
  if (!config.trustedProxies.has(req.socket.remoteAddress)) {
    return { status: 403, error: 'Connect through the JARVIS HTTPS address; direct connections are refused' };
  }
  if (lastHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase() !== 'https') {
    return { status: 403, error: 'HTTPS is required' };
  }
  if ((req.headers.host ?? '').toLowerCase() !== config.publicHost) return { status: 403, error: 'Host not allowed' };
  let pathname: string;
  try {
    pathname = new URL(req.url || '/', 'https://edge.invalid').pathname;
  } catch {
    return { status: 400, error: 'Bad request' };
  }
  if (LAN_ALLOWED_PATHS.has(pathname) || EDGE_EXTRA_PATHS.has(pathname)) return null;
  const method = (req.method || 'GET').toUpperCase();
  if (isPhoneHudGet(method, pathname)) return null;
  // Everything else must be a signed device-session call; each route still verifies the signature,
  // the device's permissions and (for enrollment approval and security settings) a fresh authenticator code.
  if (pathname.startsWith('/api/') && !isEdgeNeverPath(pathname) && isSignedApiRequest(req, sessionIsLive)) return null;
  return { status: 404, error: 'Not available on the public address' };
}
