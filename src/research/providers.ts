/**
 * Pluggable research providers. All are zero-cost and keyless. Web search engines are an interface only
 * and are DISABLED by default: the owner must choose one (some cost money), and search-engine result
 * pages are never scraped.
 *
 * Outbound providers (official-docs, wikipedia, wikidata, data-gov, web-search) send the sub-question text
 * to a third party. The text is redacted first and capped; the engine only calls them when the request
 * allows external sources.
 */
import { createHash } from 'node:crypto';
import { redactText } from '../learning/redaction.js';
import { AllowlistedFetcher, extractPageMeta, FetchRefusedError, htmlToText } from './fetcher.js';
import { isFetchAllowed, parseUrl } from './classifier.js';
import type { RawSource, SourceOrigin } from './types.js';

export interface ProviderContext {
  query: string;
  subQuestion: string;
  limit: number;
  deviceId: string;
  ownerUrls: string[];
  signal?: AbortSignal;
}

export interface ProviderResult {
  sources: RawSource[];
  /** Human-readable notes: skipped URLs, refusals, failures. Never contains page content. */
  notes: string[];
}

export interface ResearchProvider {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
  /** True when the provider contacts a third-party host. */
  readonly external: boolean;
  readonly cost: 'free' | 'owner-chosen';
  search(context: ProviderContext): Promise<ProviderResult>;
}

const shortHash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 10);
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** Text that leaves the machine: secrets/emails/phones removed, bounded. */
export function outboundQuery(text: string): string {
  return clip(redactText(text).replace(/\s+/g, ' ').trim(), 200);
}

// ---------- (a) organization knowledge ----------
export interface OrgDocumentHit { content: string; title: string; sourceName: string; documentId: string; collection?: string; updatedAt?: number }

export interface OrganizationDeps {
  searchDocuments?(deviceId: string, query: string, limit: number): Promise<OrgDocumentHit[]>;
  searchEpisodes?(query: string, limit: number): Array<{ id: string; text: string }>;
  searchMemory?(deviceId: string, query: string, limit: number): Promise<Array<{ label: string; content: string }>>;
}

const BROWSING_COLLECTION = 'browsing';

export class OrganizationKnowledgeProvider implements ResearchProvider {
  readonly id = 'org-knowledge';
  readonly label = 'Organization knowledge';
  readonly description = 'Approved organization documents, approved learning episodes and approved memory. Stays on this machine.';
  readonly defaultEnabled = true;
  readonly external = false;
  readonly cost = 'free' as const;
  constructor(private readonly deps: OrganizationDeps) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const sources: RawSource[] = [];
    const notes: string[] = [];
    try {
      const hits = await this.deps.searchDocuments?.(ctx.deviceId, ctx.subQuestion, ctx.limit) ?? [];
      for (const hit of hits) {
        if (hit.collection === BROWSING_COLLECTION) continue;
        const origin: SourceOrigin = hit.collection === 'dev-episodes' ? 'org-episode' : 'org-document';
        sources.push({
          id: `org-doc-${shortHash(hit.documentId + hit.content.slice(0, 80))}`, providerId: this.id, origin, title: hit.title || hit.sourceName,
          text: hit.content, ...(hit.updatedAt ? { updatedAt: new Date(hit.updatedAt).toISOString() } : {}),
        });
      }
    } catch { notes.push('Organization document search failed.'); }
    try {
      for (const episode of this.deps.searchEpisodes?.(ctx.subQuestion, Math.min(ctx.limit, 3)) ?? []) {
        sources.push({ id: `org-episode-${shortHash(episode.id)}`, providerId: this.id, origin: 'org-episode', title: 'Approved learning episode', text: episode.text });
      }
    } catch { notes.push('Episode search failed.'); }
    try {
      for (const item of await this.deps.searchMemory?.(ctx.deviceId, ctx.subQuestion, Math.min(ctx.limit, 3)) ?? []) {
        sources.push({ id: `org-memory-${shortHash(item.label + item.content)}`, providerId: this.id, origin: 'org-memory', title: `Memory: ${item.label}`, text: item.content });
      }
    } catch { notes.push('Memory search failed.'); }
    return { sources, notes };
  }
}

// ---------- (b) pages sent by the browser extension (document store, collection "browsing") ----------
export interface BrowsingDeps {
  searchBrowsing?(deviceId: string, query: string, limit: number): Promise<OrgDocumentHit[]>;
}

/** Recover the page URL from the first lines of a stored page ("URL: ...", "Source: ...") or from its name. */
export function sniffUrl(hit: Pick<OrgDocumentHit, 'content' | 'title' | 'sourceName'>): string | undefined {
  const head = hit.content.slice(0, 600);
  const labelled = /^(?:url|source|page|link)\s*:\s*(https?:\/\/\S+)/im.exec(head)?.[1];
  const candidate = labelled ?? [hit.sourceName, hit.title].find((v) => /^https?:\/\//i.test(v));
  return parseUrl(candidate)?.toString();
}

export class BrowsingPagesProvider implements ResearchProvider {
  readonly id = 'browsing-pages';
  readonly label = 'Pages sent by the browser extension';
  readonly description = 'Pages you chose to send from the browser extension (document store, "browsing" collection). Classified by their own URL, so a forum page is still a forum page.';
  readonly defaultEnabled = true;
  readonly external = false;
  readonly cost = 'free' as const;
  constructor(private readonly deps: BrowsingDeps) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    try {
      const hits = await this.deps.searchBrowsing?.(ctx.deviceId, ctx.subQuestion, ctx.limit) ?? [];
      const sources = hits.map((hit): RawSource => {
        const url = sniffUrl(hit);
        return {
          id: `browse-${shortHash(hit.documentId + hit.content.slice(0, 80))}`, providerId: this.id, origin: 'browsing', title: hit.title || hit.sourceName, text: hit.content,
          ...(url ? { url } : {}), ...(hit.updatedAt ? { updatedAt: new Date(hit.updatedAt).toISOString() } : {}),
        };
      });
      return { sources, notes: [] };
    } catch {
      return { sources: [], notes: ['Browsing page search failed.'] };
    }
  }
}

// ---------- (b/c) owner-supplied URLs through the allowlisted fetcher ----------
export class OwnerUrlProvider implements ResearchProvider {
  readonly id = 'owner-urls';
  readonly label = 'URLs you supply';
  readonly description = 'Fetches only URLs you give, and only from allowlisted hosts, honouring robots.txt, with a timeout and a size cap.';
  readonly defaultEnabled = true;
  readonly external = true;
  readonly cost = 'free' as const;
  constructor(private readonly fetcher: AllowlistedFetcher, private readonly allowlist: () => string[]) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const sources: RawSource[] = [];
    const notes: string[] = [];
    for (const url of ctx.ownerUrls.slice(0, 5)) {
      if (!isFetchAllowed(url, this.allowlist())) { notes.push(`Skipped ${safeHost(url)}: host is not on the fetch allowlist.`); continue; }
      try {
        const page = await this.fetcher.fetchText(url);
        sources.push(pageToSource(this.id, 'owner-url', page.url, page.contentType, page.body));
      } catch (error) {
        notes.push(`Could not fetch ${safeHost(url)}: ${error instanceof FetchRefusedError ? error.reason : 'failed'}.`);
      }
    }
    return { sources, notes };
  }
}

function safeHost(url: string): string {
  return parseUrl(url)?.hostname ?? 'invalid URL';
}

export function pageToSource(providerId: string, origin: SourceOrigin, url: string, contentType: string, body: string): RawSource {
  const html = /html/i.test(contentType);
  const meta = html ? extractPageMeta(body) : {};
  const text = html ? htmlToText(body) : body;
  return {
    id: `${origin}-${shortHash(url)}`, providerId, origin, url, title: meta.title ?? url, text: clip(text, 20_000),
    ...(meta.publishedAt ? { publishedAt: meta.publishedAt } : {}), ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}), ...(meta.author ? { author: meta.author } : {}),
  };
}

// ---------- (c) official documentation: MDN's public search API ----------
export class OfficialDocsProvider implements ResearchProvider {
  readonly id = 'official-docs';
  readonly label = 'Official documentation (MDN search API)';
  readonly description = 'Keyless MDN search API on an allowlisted host. Other official-docs sites are reached through URLs you supply.';
  readonly defaultEnabled = true;
  readonly external = true;
  readonly cost = 'free' as const;
  constructor(private readonly apiFetcher: AllowlistedFetcher) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const q = outboundQuery(ctx.subQuestion);
    if (!q) return { sources: [], notes: [] };
    try {
      const page = await this.apiFetcher.fetchText(`https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(q)}&locale=en-US&size=${Math.min(ctx.limit, 3)}`);
      const data = JSON.parse(page.body) as { documents?: Array<{ title?: string; summary?: string; mdn_url?: string; slug?: string }> };
      const sources = (data.documents ?? []).filter((d) => d.mdn_url && d.summary).slice(0, ctx.limit).map((d): RawSource => {
        const url = `https://developer.mozilla.org${d.mdn_url}`;
        return { id: `mdn-${shortHash(url)}`, providerId: this.id, origin: 'official-docs', url, title: String(d.title ?? d.slug ?? url).slice(0, 200), text: clip(String(d.summary), 2000) };
      });
      return { sources, notes: [] };
    } catch (error) {
      return { sources: [], notes: [`MDN search unavailable (${error instanceof FetchRefusedError ? error.reason : 'failed'}).`] };
    }
  }
}

// ---------- (d) Wikipedia REST ----------
export class WikipediaProvider implements ResearchProvider {
  readonly id = 'wikipedia';
  readonly label = 'Wikipedia (REST API)';
  readonly description = 'Free keyless Wikimedia REST API; automated use allowed with a descriptive User-Agent. Community-edited, so tier 7 unless you change the rule.';
  readonly defaultEnabled = true;
  readonly external = true;
  readonly cost = 'free' as const;
  constructor(private readonly apiFetcher: AllowlistedFetcher) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const q = outboundQuery(ctx.subQuestion);
    if (!q) return { sources: [], notes: [] };
    const sources: RawSource[] = [];
    try {
      const search = JSON.parse((await this.apiFetcher.fetchText(`https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(q)}&limit=${Math.min(ctx.limit, 2)}`)).body) as { pages?: Array<{ key?: string }> };
      for (const page of (search.pages ?? []).slice(0, 2)) {
        if (!page.key || !/^[^/?#]{1,200}$/.test(page.key)) continue;
        try {
          const summary = JSON.parse((await this.apiFetcher.fetchText(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.key)}`)).body) as
            { title?: string; extract?: string; timestamp?: string; content_urls?: { desktop?: { page?: string } } };
          const url = summary.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(page.key)}`;
          if (summary.extract) {
            sources.push({ id: `wiki-${shortHash(url)}`, providerId: this.id, origin: 'wikipedia', url, title: summary.title ?? page.key, text: clip(summary.extract, 3000),
              ...(summary.timestamp && !Number.isNaN(Date.parse(summary.timestamp)) ? { updatedAt: new Date(summary.timestamp).toISOString() } : {}) });
          }
        } catch { /* one page failing does not fail the search */ }
      }
      return { sources, notes: [] };
    } catch (error) {
      return { sources, notes: [`Wikipedia unavailable (${error instanceof FetchRefusedError ? error.reason : 'failed'}).`] };
    }
  }
}

// ---------- (d) Wikidata ----------
export class WikidataProvider implements ResearchProvider {
  readonly id = 'wikidata';
  readonly label = 'Wikidata';
  readonly description = 'Free keyless Wikidata entity search (wbsearchentities). Community-edited structured data.';
  readonly defaultEnabled = true;
  readonly external = true;
  readonly cost = 'free' as const;
  constructor(private readonly apiFetcher: AllowlistedFetcher) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const q = outboundQuery(ctx.subQuestion);
    if (!q) return { sources: [], notes: [] };
    try {
      const page = await this.apiFetcher.fetchText(`https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(q)}&language=en&format=json&limit=${Math.min(ctx.limit, 3)}`);
      const data = JSON.parse(page.body) as { search?: Array<{ id?: string; label?: string; description?: string; concepturi?: string }> };
      const sources = (data.search ?? []).filter((e) => e.id && e.label && e.description).slice(0, ctx.limit).map((e): RawSource => {
        const url = `https://www.wikidata.org/wiki/${e.id}`;
        return { id: `wikidata-${e.id}`, providerId: this.id, origin: 'wikidata', url, title: String(e.label), text: `${e.label} (Wikidata ${e.id}) is described as: ${e.description}.` };
      });
      return { sources, notes: [] };
    } catch (error) {
      return { sources: [], notes: [`Wikidata unavailable (${error instanceof FetchRefusedError ? error.reason : 'failed'}).`] };
    }
  }
}

// ---------- (d) data.gov catalog (CKAN package_search, keyless) ----------
export class DataGovProvider implements ResearchProvider {
  readonly id = 'data-gov';
  readonly label = 'data.gov catalog';
  readonly description = 'Keyless CKAN dataset catalog search at catalog.data.gov (US government). data.gov.in is not included: its API needs a key.';
  readonly defaultEnabled = true;
  readonly external = true;
  readonly cost = 'free' as const;
  constructor(private readonly apiFetcher: AllowlistedFetcher) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    const q = outboundQuery(ctx.subQuestion);
    if (!q) return { sources: [], notes: [] };
    try {
      const page = await this.apiFetcher.fetchText(`https://catalog.data.gov/api/3/action/package_search?q=${encodeURIComponent(q)}&rows=${Math.min(ctx.limit, 3)}`);
      const data = JSON.parse(page.body) as { result?: { results?: Array<{ name?: string; title?: string; notes?: string; metadata_modified?: string; organization?: { title?: string } }> } };
      const sources = (data.result?.results ?? []).filter((d) => d.name && d.title).slice(0, ctx.limit).map((d): RawSource => {
        const url = `https://catalog.data.gov/dataset/${encodeURIComponent(String(d.name))}`;
        const text = `${d.title}${d.organization?.title ? ` is a dataset published by ${d.organization.title}` : ''}. ${d.notes ?? ''}`;
        return { id: `datagov-${shortHash(url)}`, providerId: this.id, origin: 'data-gov', url, title: String(d.title).slice(0, 200), text: clip(text, 3000),
          ...(d.metadata_modified && !Number.isNaN(Date.parse(d.metadata_modified)) ? { updatedAt: new Date(d.metadata_modified).toISOString() } : {}) };
      });
      return { sources, notes: [] };
    } catch (error) {
      return { sources: [], notes: [`data.gov catalog unavailable (${error instanceof FetchRefusedError ? error.reason : 'failed'}).`] };
    }
  }
}

// ---------- web search: pluggable, DISABLED by default ----------
export interface WebSearchBackend {
  readonly name: string;
  /** Must use an official search API the owner has chosen. Never scrape result pages. */
  search(query: string, limit: number, signal?: AbortSignal): Promise<Array<{ url: string; title: string; snippet: string; date?: string }>>;
}

export class WebSearchProvider implements ResearchProvider {
  readonly id = 'web-search';
  readonly label = 'Web search (owner-chosen backend)';
  readonly description = 'Disabled by default. The owner must pick a search API backend (some cost money) and enable it.';
  readonly defaultEnabled = false;
  readonly external = true;
  readonly cost = 'owner-chosen' as const;
  constructor(private readonly backend?: WebSearchBackend) {}

  async search(ctx: ProviderContext): Promise<ProviderResult> {
    if (!this.backend) return { sources: [], notes: ['Web search is enabled but no search backend is configured.'] };
    try {
      const hits = await this.backend.search(outboundQuery(ctx.subQuestion), ctx.limit, ctx.signal);
      return {
        sources: hits.slice(0, ctx.limit).filter((h) => parseUrl(h.url)).map((h): RawSource => ({
          id: `web-${shortHash(h.url)}`, providerId: this.id, origin: 'web-search', url: h.url, title: clip(h.title, 200), text: clip(h.snippet, 2000),
          ...(h.date && !Number.isNaN(Date.parse(h.date)) ? { publishedAt: new Date(h.date).toISOString() } : {}),
        })),
        notes: [],
      };
    } catch {
      return { sources: [], notes: [`Web search backend "${this.backend.name}" failed.`] };
    }
  }
}
