export * from './types.js';
export * from './config.js';
export * from './classifier.js';
export * from './claims.js';
export * from './scoring.js';
export * from './fetcher.js';
export * from './providers.js';
export * from './sessionStore.js';
export * from './engine.js';

import { AllowlistedFetcher, type FetchLike } from './fetcher.js';
import {
  BrowsingPagesProvider, DataGovProvider, OfficialDocsProvider, OrganizationKnowledgeProvider, OwnerUrlProvider, WebSearchProvider, WikidataProvider, WikipediaProvider,
  type BrowsingDeps, type OrganizationDeps, type ResearchProvider, type WebSearchBackend,
} from './providers.js';
import type { ResearchConfig } from './types.js';

/** The full provider list. Web search is present but disabled by default (config.providers['web-search'] === false). */
export function buildResearchProviders(config: () => ResearchConfig, deps: {
  organization?: OrganizationDeps; browsing?: BrowsingDeps; searchBackend?: WebSearchBackend; fetchImpl?: FetchLike;
}): ResearchProvider[] {
  const base = (respectRobots: boolean) => new AllowlistedFetcher({
    allowlist: () => config().fetchAllowlist, userAgent: config().fetch.userAgent, timeoutMs: config().fetch.timeoutMs, maxBytes: config().fetch.maxBytes,
    respectRobots, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const pageFetcher = base(true);
  // Documented keyless APIs are meant for automated use under their own terms; pages always honour robots.txt.
  const apiFetcher = base(false);
  return [
    new OrganizationKnowledgeProvider(deps.organization ?? {}),
    new BrowsingPagesProvider(deps.browsing ?? {}),
    new OwnerUrlProvider(pageFetcher, () => config().fetchAllowlist),
    new OfficialDocsProvider(apiFetcher),
    new WikipediaProvider(apiFetcher),
    new WikidataProvider(apiFetcher),
    new DataGovProvider(apiFetcher),
    new WebSearchProvider(deps.searchBackend),
  ];
}
