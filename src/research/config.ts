/**
 * Editable research configuration. Defaults are built in; an optional JSON file (owner-editable,
 * no secrets) overrides top-level keys. Invalid overrides are ignored key by key, never trusted.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DomainRule, ResearchConfig, ScoreWeights, SourceTier } from './types.js';

const rule = (tier: SourceTier, hosts: string[], label: string): DomainRule[] => hosts.map((host) => ({ host, tier, label }));

export const DEFAULT_DOMAIN_RULES: DomainRule[] = [
  // 1. Official documentation of major languages, frameworks and standards.
  ...rule(1, [
    'developer.mozilla.org', 'docs.python.org', 'nodejs.org', 'www.typescriptlang.org', 'typescriptlang.org', 'react.dev', 'vuejs.org',
    'angular.dev', 'go.dev', 'doc.rust-lang.org', 'www.rust-lang.org', 'kotlinlang.org', 'www.postgresql.org', 'sqlite.org', 'www.sqlite.org',
    'git-scm.com', 'www.w3.org', 'html.spec.whatwg.org', 'tc39.es', 'datatracker.ietf.org', 'www.rfc-editor.org', 'docs.djangoproject.com',
    'nextjs.org', 'expressjs.com', 'spring.io', 'laravel.com', 'flask.palletsprojects.com', 'fastapi.tiangolo.com', 'numpy.org',
    'pandas.pydata.org', 'kubernetes.io', 'docs.oracle.com', 'openjdk.org', 'dotnet.microsoft.com', 'docs.swift.org', 'www.php.net',
    'ruby-doc.org', 'www.ruby-lang.org', 'en.cppreference.com', 'wiki.postgresql.org',
  ], 'Official language/framework documentation'),
  // 2. Government.
  ...rule(2, ['*.gov', '*.gov.in', '*.nic.in', '*.gov.uk', '*.europa.eu', '*.mil', '*.gc.ca', '*.gov.au', 'who.int', 'data.gov.in'], 'Government'),
  // 3. Vendor documentation.
  ...rule(3, [
    'learn.microsoft.com', 'docs.microsoft.com', 'docs.aws.amazon.com', 'cloud.google.com', 'developer.apple.com', 'developer.android.com',
    'developers.google.com', 'firebase.google.com', 'docs.docker.com', 'docs.github.com', 'developer.hashicorp.com', 'docs.stripe.com',
    'help.openai.com', 'platform.openai.com', 'docs.anthropic.com', 'developer.nvidia.com', 'docs.nvidia.com', 'www.ibm.com',
    'docs.redhat.com', 'access.redhat.com', 'dev.mysql.com', 'redis.io', 'www.mongodb.com',
  ], 'Vendor documentation'),
  // 5. Academic.
  ...rule(5, [
    'arxiv.org', 'doi.org', 'dx.doi.org', 'acm.org', 'dl.acm.org', 'ieee.org', 'ieeexplore.ieee.org', 'link.springer.com', 'springer.com',
    'sciencedirect.com', 'nature.com', 'pubmed.ncbi.nlm.nih.gov', 'semanticscholar.org', 'openreview.net', 'aclanthology.org', 'jstor.org',
    '*.edu', '*.ac.in', '*.ac.uk',
  ], 'Academic'),
  // 6. Reputable technical blogs.
  ...rule(6, [
    'martinfowler.com', 'blog.cloudflare.com', 'engineering.fb.com', 'netflixtechblog.com', 'web.dev', 'css-tricks.com', 'www.smashingmagazine.com',
    'lwn.net', 'github.blog', 'stackoverflow.blog', 'www.infoq.com', 'thenewstack.io', 'arstechnica.com', '2ality.com', 'www.joelonsoftware.com',
    'www.brendangregg.com', 'engineering.atspotify.com', 'eng.uber.com',
  ], 'Technical blog'),
  // 7. Community discussions (and community-edited encyclopedias).
  ...rule(7, [
    'stackoverflow.com', '*.stackexchange.com', 'superuser.com', 'serverfault.com', 'askubuntu.com', 'reddit.com', '*.reddit.com',
    'news.ycombinator.com', 'dev.to', 'medium.com', 'quora.com', 'hashnode.dev', '*.wikipedia.org', '*.wikidata.org', 'github.com',
  ], 'Community'),
  // 8. Social media.
  ...rule(8, [
    'x.com', 'twitter.com', 'facebook.com', 'www.facebook.com', 'linkedin.com', 'www.linkedin.com', 'instagram.com', 'tiktok.com',
    'threads.net', 'youtube.com', 'www.youtube.com', 't.me', 'discord.com',
  ], 'Social media'),
  // Path-specific rules (most specific wins).
  { host: 'data.gov', tier: 2, label: 'Government' },
  { host: '*.data.gov', tier: 2, label: 'Government' },
  { host: 'aws.amazon.com', pathPrefix: '/blogs', tier: 6, label: 'Technical blog' },
  { host: 'aws.amazon.com', pathPrefix: '/documentation', tier: 3, label: 'Vendor documentation' },
  { host: 'github.com', pathContains: '/discussions', tier: 7, label: 'Community' },
  { host: 'go.dev', pathPrefix: '/blog', tier: 1, label: 'Official blog' },
];

/** Fetch allowlist: official documentation hosts plus the keyless API hosts the public-API provider uses. */
export const DEFAULT_FETCH_ALLOWLIST: string[] = [
  'developer.mozilla.org', 'docs.python.org', 'nodejs.org', 'www.typescriptlang.org', 'react.dev', 'go.dev', 'doc.rust-lang.org',
  'www.postgresql.org', 'git-scm.com', 'kubernetes.io', 'docs.djangoproject.com', 'en.wikipedia.org', 'www.wikidata.org', 'catalog.data.gov',
];

export const DEFAULT_WEIGHTS: ScoreWeights = {
  authority: 0.30, accuracy: 0.20, freshness: 0.15, relevance: 0.20, author: 0.05, citations: 0.05, validation: 0.05,
};

export const DEFAULT_CONFIG: ResearchConfig = {
  domainRules: DEFAULT_DOMAIN_RULES,
  fetchAllowlist: DEFAULT_FETCH_ALLOWLIST,
  orgRepoPrefixes: ['github.com/ASAA1229/'],
  knownAuthors: [],
  weights: DEFAULT_WEIGHTS,
  freshnessWindowDays: { high: 365, medium: 3 * 365, low: 10 * 365 },
  sensitivityKeywords: {
    high: ['latest', 'current', 'version', 'release', 'security', 'vulnerability', 'cve', 'deprecated', 'price', 'pricing', 'law', 'regulation', 'tax',
      'compliance', 'policy', 'breaking change', 'changelog', 'api', 'rate limit', 'support', 'today', 'recent', 'new'],
    low: ['history', 'definition', 'what is', 'theorem', 'algorithm', 'principle', 'concept', 'origin', 'math'],
  },
  // Only zero-cost, keyless providers are on by default. Web search must be chosen by the owner.
  providers: {
    'org-knowledge': true, 'browsing-pages': true, 'owner-urls': true, 'official-docs': true,
    wikipedia: true, wikidata: true, 'data-gov': true, 'web-search': false,
  },
  fetch: { timeoutMs: 8000, maxBytes: 512 * 1024, userAgent: 'JARVIS-Research/1.0 (local owner-run research assistant; https://github.com/ASAA1229/JARVIS)' },
};

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 200);
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function validRule(v: unknown): v is DomainRule {
  if (!isObject(v)) return false;
  const tier = v['tier'];
  return typeof v['host'] === 'string' && HOST_PATTERN.test(v['host']) && typeof tier === 'number' && Number.isInteger(tier) && tier >= 1 && tier <= 8 &&
    (v['pathPrefix'] === undefined || typeof v['pathPrefix'] === 'string') && (v['pathContains'] === undefined || typeof v['pathContains'] === 'string') &&
    (v['label'] === undefined || typeof v['label'] === 'string');
}

/** Merge an untrusted override object into the defaults, key by key. Invalid keys are dropped. */
export function mergeConfig(override: unknown, base: ResearchConfig = DEFAULT_CONFIG): ResearchConfig {
  const out: ResearchConfig = JSON.parse(JSON.stringify(base)) as ResearchConfig;
  if (!isObject(override)) return out;
  const rules = override['domainRules'];
  if (Array.isArray(rules) && rules.length <= 2000 && rules.every(validRule)) out.domainRules = rules as DomainRule[];
  const allow = override['fetchAllowlist'];
  if (isStringList(allow, 500) && allow.every((h) => HOST_PATTERN.test(h))) out.fetchAllowlist = allow;
  if (isStringList(override['orgRepoPrefixes'], 100)) out.orgRepoPrefixes = override['orgRepoPrefixes'];
  const authors = override['knownAuthors'];
  if (Array.isArray(authors) && authors.length <= 1000 &&
      authors.every((a) => isObject(a) && typeof a['name'] === 'string' && typeof a['reputation'] === 'number' && a['reputation'] >= 0 && a['reputation'] <= 1)) {
    out.knownAuthors = authors as ResearchConfig['knownAuthors'];
  }
  const weights = override['weights'];
  if (isObject(weights)) {
    const w = { ...out.weights };
    for (const key of Object.keys(w) as Array<keyof ScoreWeights>) {
      const value = weights[key];
      if (typeof value === 'number' && value >= 0 && value <= 1) w[key] = value;
    }
    if (Object.values(w).some((x) => x > 0)) out.weights = w;
  }
  const windows = override['freshnessWindowDays'];
  if (isObject(windows)) {
    for (const key of ['high', 'medium', 'low'] as const) {
      const v = windows[key];
      if (typeof v === 'number' && v >= 7 && v <= 36500) out.freshnessWindowDays[key] = v;
    }
  }
  const keywords = override['sensitivityKeywords'];
  if (isObject(keywords)) {
    for (const key of ['high', 'low'] as const) {
      const v = keywords[key];
      if (isStringList(v, 200)) out.sensitivityKeywords[key] = v.map((s) => s.toLowerCase());
    }
  }
  const providers = override['providers'];
  if (isObject(providers)) {
    for (const [id, enabled] of Object.entries(providers)) if (/^[a-z0-9-]{1,40}$/.test(id) && typeof enabled === 'boolean') out.providers[id] = enabled;
  }
  const fetchCfg = override['fetch'];
  if (isObject(fetchCfg)) {
    if (typeof fetchCfg['timeoutMs'] === 'number' && fetchCfg['timeoutMs'] >= 1000 && fetchCfg['timeoutMs'] <= 30000) out.fetch.timeoutMs = fetchCfg['timeoutMs'];
    if (typeof fetchCfg['maxBytes'] === 'number' && fetchCfg['maxBytes'] >= 10_000 && fetchCfg['maxBytes'] <= 2_000_000) out.fetch.maxBytes = fetchCfg['maxBytes'];
    // The User-Agent is fixed: an override could smuggle personal data into outbound requests.
  }
  return out;
}

export function loadResearchConfig(path?: string): ResearchConfig {
  if (!path || !existsSync(path)) return mergeConfig(undefined);
  try {
    return mergeConfig(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch {
    return mergeConfig(undefined);
  }
}

export function saveResearchConfig(path: string, config: ResearchConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
}
