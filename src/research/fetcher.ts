/**
 * Allowlisted, polite fetcher (zero cost, no credentials).
 *
 * - https only, host must be on the allowlist, re-checked on every redirect hop (manual redirects, max 3)
 * - no cookies, no credentials, no referrer; descriptive User-Agent without personal data
 * - robots.txt is fetched and honoured per origin (unreachable or 5xx robots fails closed)
 * - request timeout and a hard response size cap (stream is cancelled at the cap)
 * - only textual content types are accepted
 */
import { isFetchAllowed } from './classifier.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class FetchRefusedError extends Error {
  constructor(readonly reason: 'not-allowlisted' | 'robots-disallowed' | 'robots-unavailable' | 'too-large' | 'bad-content-type' | 'http-error' | 'timeout' | 'redirect' | 'network', message: string) {
    super(message);
    this.name = 'FetchRefusedError';
  }
}

export interface FetcherOptions {
  allowlist: () => string[];
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  fetchImpl?: FetchLike;
  respectRobots?: boolean;
}

export interface FetchedPage {
  url: string;
  contentType: string;
  body: string;
  /** True when the body was cut at the size cap. */
  truncated: boolean;
}

interface RobotsRules { groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> }

export function parseRobots(text: string): RobotsRules {
  const groups: RobotsRules['groups'] = [];
  let current: RobotsRules['groups'][number] | undefined;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === 'allow' || field === 'disallow') && current) {
      lastWasAgent = false;
      if (value) current.rules.push({ allow: field === 'allow', path: value });
      else if (field === 'disallow') current.rules.push({ allow: true, path: '/' });
    } else {
      lastWasAgent = false;
    }
  }
  return { groups };
}

function robotsPatternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = new RegExp('^' + body.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''));
  return regex.test(path);
}

export function robotsAllows(rules: RobotsRules, userAgent: string, path: string): boolean {
  const product = userAgent.split(/[\s/]/)[0]!.toLowerCase();
  const specific = rules.groups.filter((g) => g.agents.some((a) => a !== '*' && product.includes(a)));
  const applicable = specific.length ? specific : rules.groups.filter((g) => g.agents.includes('*'));
  let best: { allow: boolean; length: number } | undefined;
  for (const group of applicable) {
    for (const rule of group.rules) {
      if (!robotsPatternMatches(rule.path, path)) continue;
      const length = rule.path.length;
      if (!best || length > best.length || (length === best.length && rule.allow)) best = { allow: rule.allow, length };
    }
  }
  return best ? best.allow : true;
}

const TEXT_TYPES = /^(text\/(html|plain|xml|markdown)|application\/(json|xml|xhtml\+xml|ld\+json))/i;
const MAX_REDIRECTS = 3;
const ROBOTS_MAX_BYTES = 128 * 1024;

export class AllowlistedFetcher {
  private readonly robotsCache = new Map<string, { rules: RobotsRules | null; at: number }>();
  private readonly doFetch: FetchLike;

  constructor(private readonly options: FetcherOptions) {
    this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private baseInit(signal: AbortSignal): RequestInit {
    return {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
      headers: { 'User-Agent': this.options.userAgent, Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1', 'Accept-Language': 'en' },
    };
  }

  private async readCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
    if (!response.body) return { text: '', truncated: false };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        chunks.push(value.slice(0, maxBytes - size));
        size = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated };
  }

  private async robotsFor(url: URL): Promise<RobotsRules | null> {
    const cached = this.robotsCache.get(url.origin);
    if (cached && Date.now() - cached.at < 3_600_000) return cached.rules;
    let rules: RobotsRules | null;
    try {
      const response = await this.requestRaw(new URL('/robots.txt', url.origin).toString());
      if (response.status === 404 || response.status === 410) {
        rules = { groups: [] };
      } else if (response.status >= 200 && response.status < 300) {
        rules = parseRobots((await this.readCapped(response, ROBOTS_MAX_BYTES)).text);
      } else {
        rules = null; // 401/403/5xx: do not crawl
      }
    } catch {
      rules = null;
    }
    this.robotsCache.set(url.origin, { rules, at: Date.now() });
    return rules;
  }

  /** One request with timeout, following allowlisted redirects only. */
  private async requestRaw(startUrl: string): Promise<Response & { finalUrl?: string }> {
    let current = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isFetchAllowed(current, this.options.allowlist())) throw new FetchRefusedError('not-allowlisted', `Host is not on the fetch allowlist: ${new URL(current).hostname}`);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
      let response: Response;
      try {
        response = await this.doFetch(current, this.baseInit(controller.signal));
      } catch (error) {
        clearTimeout(timer);
        if (controller.signal.aborted) throw new FetchRefusedError('timeout', 'Request timed out');
        throw new FetchRefusedError('network', error instanceof Error ? error.message : 'network error');
      }
      // The timer also covers the body read: it is cleared by the caller finishing reads below.
      response = this.withTimerCleanup(response, timer);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        clearTimeout(timer);
        if (!location) throw new FetchRefusedError('redirect', 'Redirect without a location');
        current = new URL(location, current).toString();
        continue;
      }
      return Object.assign(response, { finalUrl: current });
    }
    throw new FetchRefusedError('redirect', 'Too many redirects');
  }

  private withTimerCleanup(response: Response, timer: ReturnType<typeof setTimeout>): Response {
    // Keep the abort timer alive while the body streams, then clear it. The caller reads the body once.
    const clear = () => clearTimeout(timer);
    const original = response.body;
    if (!original) { clear(); return response; }
    const reader = original.getReader();
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { clear(); controller.close(); } else controller.enqueue(value);
        } catch (error) { clear(); controller.error(error); }
      },
      cancel(reason) { clear(); return reader.cancel(reason); },
    });
    return new Response(wrapped, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  /** Fetch a page as text. Throws FetchRefusedError with a reason when policy forbids or the request fails. */
  async fetchText(rawUrl: string): Promise<FetchedPage> {
    if (!isFetchAllowed(rawUrl, this.options.allowlist())) throw new FetchRefusedError('not-allowlisted', 'URL is not on the fetch allowlist');
    const url = new URL(rawUrl);
    if (this.options.respectRobots !== false) {
      const rules = await this.robotsFor(url);
      if (rules === null) throw new FetchRefusedError('robots-unavailable', 'robots.txt could not be read; not fetching');
      if (!robotsAllows(rules, this.options.userAgent, url.pathname + url.search)) throw new FetchRefusedError('robots-disallowed', 'robots.txt disallows this path for automated clients');
    }
    const response = await this.requestRaw(rawUrl);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new FetchRefusedError('http-error', `HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!TEXT_TYPES.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new FetchRefusedError('bad-content-type', `Unsupported content type: ${contentType || 'unknown'}`);
    }
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > this.options.maxBytes * 4) {
      await response.body?.cancel().catch(() => undefined);
      throw new FetchRefusedError('too-large', 'Response is far larger than the size cap');
    }
    const { text, truncated } = await this.readCapped(response, this.options.maxBytes);
    return { url: response.finalUrl ?? rawUrl, contentType, body: text, truncated };
  }
}

// ---------- HTML to text and metadata ----------
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') { const code = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : ' '; }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface PageMeta { title?: string; publishedAt?: string; updatedAt?: string; author?: string }

function metaContent(html: string, names: string[]): string | undefined {
  for (const name of names) {
    const a = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${name}["'][^>]*content=["']([^"']+)["']`, 'i').exec(html);
    if (a?.[1]) return a[1];
    const b = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${name}["']`, 'i').exec(html);
    if (b?.[1]) return b[1];
  }
  return undefined;
}

const validDate = (value: string | undefined): string | undefined => (value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined);

export function extractPageMeta(html: string): PageMeta {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim();
  const published = validDate(metaContent(html, ['article:published_time', 'datePublished', 'date', 'DC.date.issued']) ??
    /"datePublished"\s*:\s*"([^"]+)"/.exec(html)?.[1] ?? /<time[^>]+datetime=["']([^"']+)["']/i.exec(html)?.[1]);
  const updated = validDate(metaContent(html, ['article:modified_time', 'dateModified', 'last-modified', 'og:updated_time']) ?? /"dateModified"\s*:\s*"([^"]+)"/.exec(html)?.[1]);
  const author = metaContent(html, ['author', 'article:author']);
  return {
    ...(title ? { title: htmlToText(title).slice(0, 200) } : {}),
    ...(published ? { publishedAt: published } : {}),
    ...(updated ? { updatedAt: updated } : {}),
    ...(author ? { author: author.slice(0, 100) } : {}),
  };
}
