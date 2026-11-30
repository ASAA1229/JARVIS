import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifySource, classifyUrl, isFetchAllowed } from '../src/research/classifier.js';
import { compareClaims, extractClaims, freshness, staleYearMention, topicSensitivity } from '../src/research/claims.js';
import { DEFAULT_CONFIG, mergeConfig } from '../src/research/config.js';
import { AUTHORITY_BY_TIER, scoreSource } from '../src/research/scoring.js';

const cfg = DEFAULT_CONFIG;
const DAY = 86_400_000;

test('domain rules classify URLs into the owner priority tiers', () => {
  const tier = (url: string) => classifyUrl(url, cfg).tier;
  assert.equal(tier('https://developer.mozilla.org/en-US/docs/Web/JavaScript'), 1);
  assert.equal(tier('https://docs.python.org/3/library/os.html'), 1);
  assert.equal(tier('https://www.irs.gov/forms'), 2);
  assert.equal(tier('https://data.gov.in/catalog'), 2);
  assert.equal(tier('https://meity.gov.in/page'), 2);
  assert.equal(tier('https://learn.microsoft.com/en-us/azure'), 3);
  assert.equal(tier('https://arxiv.org/abs/1706.03762'), 5);
  assert.equal(tier('https://doi.org/10.1145/3292500'), 5);
  assert.equal(tier('https://ieeexplore.ieee.org/document/1'), 5);
  assert.equal(tier('https://martinfowler.com/articles/x.html'), 6);
  assert.equal(tier('https://stackoverflow.com/questions/1'), 7);
  assert.equal(tier('https://www.reddit.com/r/node'), 7);
  assert.equal(tier('https://old.reddit.com/r/node'), 7);
  assert.equal(tier('https://github.com/someone/repo/discussions/4'), 7);
  assert.equal(tier('https://x.com/someone/status/1'), 8);
  assert.equal(tier('https://www.linkedin.com/posts/abc'), 8);
  assert.equal(tier('https://www.facebook.com/page'), 8);
  assert.equal(tier('https://unknown-blog.example/post'), 9);
  assert.equal(classifyUrl('not a url', cfg).tier, 9);
});

test('a lookalike host is not classified as the real domain', () => {
  assert.equal(classifyUrl('https://developer.mozilla.org.evil.example/x', cfg).tier, 9);
  assert.equal(classifyUrl('https://notgov.example/x', cfg).tier, 9);
  assert.equal(classifyUrl('https://fakegov.in/x', cfg).tier, 9);
});

test('the organization own repositories and approved documents are tier 4', () => {
  assert.equal(classifyUrl('https://github.com/ASAA1229/JARVIS/blob/new/README.md', cfg).tier, 4);
  assert.equal(classifyUrl('https://github.com/other/repo', cfg).tier, 7);
  for (const origin of ['org-document', 'org-episode', 'org-memory'] as const) assert.equal(classifySource({ origin }, cfg).tier, 4);
  // An organization document that merely mentions a social URL stays tier 4.
  assert.equal(classifySource({ origin: 'org-document', url: 'https://x.com/a' }, cfg).tier, 4);
  assert.equal(classifySource({ origin: 'browsing', url: 'https://x.com/a' }, cfg).tier, 8);
});

test('the rule registry is editable and invalid overrides are ignored', () => {
  const custom = mergeConfig({ domainRules: [{ host: 'wiki.corp.example', tier: 4 }], weights: { authority: 0.5, bogus: 1 }, providers: { 'web-search': true }, fetch: { userAgent: 'someone@example.com' } });
  assert.equal(classifyUrl('https://wiki.corp.example/a', custom).tier, 4);
  assert.equal(custom.weights.authority, 0.5);
  assert.equal(custom.providers['web-search'], true);
  assert.equal(custom.fetch.userAgent, DEFAULT_CONFIG.fetch.userAgent, 'the User-Agent cannot be overridden');
  const bad = mergeConfig({ domainRules: [{ host: 'x', tier: 99 }], fetchAllowlist: ['not a host'] });
  assert.equal(bad.domainRules.length, DEFAULT_CONFIG.domainRules.length);
  assert.deepEqual(bad.fetchAllowlist, DEFAULT_CONFIG.fetchAllowlist);
  assert.equal(DEFAULT_CONFIG.providers['web-search'], false, 'web search is disabled by default');
});

test('fetch allowlist: https only, listed hosts only, no IP literals or credentials', () => {
  const allow = ['developer.mozilla.org', '*.python.org'];
  assert.equal(isFetchAllowed('https://developer.mozilla.org/x', allow), true);
  assert.equal(isFetchAllowed('https://docs.python.org/3/', allow), true);
  assert.equal(isFetchAllowed('http://developer.mozilla.org/x', allow), false);
  assert.equal(isFetchAllowed('https://evil.example/x', allow), false);
  assert.equal(isFetchAllowed('https://developer.mozilla.org.evil.example/', allow), false);
  assert.equal(isFetchAllowed('https://127.0.0.1/', ['127.0.0.1']), false);
  assert.equal(isFetchAllowed('https://user:pw@developer.mozilla.org/', allow), false);
});

const base = { tier: 1 as const, agreeing: 0, conflicting: 0, freshnessValue: 1, freshnessNote: 'fresh', relevance: 1, validation: 'unverified' as const };

test('score math: weighted sum of components, explained, bounded 0-100', () => {
  const s = scoreSource(base, cfg);
  // authority 1.0*0.30 + accuracy 0.5*0.20 + freshness 1*0.15 + relevance 1*0.20 + author 0.5*0.05 + citations 0.5*0.05 + validation 0.5*0.05 = 0.30+0.10+0.15+0.20+0.025+0.025+0.025 = 0.825
  assert.equal(s.total, 83);
  assert.equal(s.components.authority.points, 30);
  assert.equal(s.components.accuracy.points, 10);
  assert.match(s.explanation, /^Score 83\/100\./);
  assert.match(s.explanation, /authority 30/);
  const worst = scoreSource({ ...base, tier: 9, agreeing: 0, conflicting: 4, freshnessValue: 0, relevance: 0, validation: 'disputed' }, cfg);
  assert.ok(worst.total >= 0 && worst.total < 10, `got ${worst.total}`);
  for (const key of Object.keys(s.components) as Array<keyof typeof s.components>) assert.ok(s.components[key].note.length > 0);
});

test('authority follows the tier order and weights come from config', () => {
  const order = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
  for (let i = 1; i < order.length; i += 1) assert.ok(AUTHORITY_BY_TIER[order[i - 1]!] > AUTHORITY_BY_TIER[order[i]!]);
  const t1 = scoreSource({ ...base, tier: 1 }, cfg).total;
  const t8 = scoreSource({ ...base, tier: 8 }, cfg).total;
  assert.ok(t1 > t8);
  const authorityOnly = mergeConfig({ weights: { authority: 1, accuracy: 0, freshness: 0, relevance: 0, author: 0, citations: 0, validation: 0 } });
  assert.equal(scoreSource({ ...base, tier: 1 }, authorityOnly).total, 100);
  assert.equal(scoreSource({ ...base, tier: 8 }, authorityOnly).total, 15);
});

test('accuracy, author, citations and owner validation move the score; unknown author is neutral', () => {
  const neutral = scoreSource(base, cfg).total;
  assert.ok(scoreSource({ ...base, agreeing: 3 }, cfg).total > neutral);
  assert.ok(scoreSource({ ...base, conflicting: 3 }, cfg).total < neutral);
  assert.ok(scoreSource({ ...base, validation: 'verified' }, cfg).total > neutral);
  assert.ok(scoreSource({ ...base, validation: 'disputed' }, cfg).total < neutral);
  assert.ok(scoreSource({ ...base, citationCount: 5000 }, cfg).total > neutral);
  assert.equal(scoreSource({ ...base, author: 'Nobody Known' }, cfg).components.author.value, 0.5);
  const known = mergeConfig({ knownAuthors: [{ name: 'Ada Lovelace', reputation: 0.95 }] });
  assert.equal(scoreSource({ ...base, author: 'ada lovelace' }, known).components.author.value, 0.95);
});

test('topic sensitivity and the outdated-date logic', () => {
  assert.equal(topicSensitivity('what is the latest Node.js release?', cfg.sensitivityKeywords), 'high');
  assert.equal(topicSensitivity('history of the sorting algorithm', cfg.sensitivityKeywords), 'low');
  assert.equal(topicSensitivity('how do I format a string', cfg.sensitivityKeywords), 'medium');
  const now = Date.parse('2026-11-25T00:00:00Z');
  const high = cfg.freshnessWindowDays.high;
  assert.equal(freshness(new Date(now - 30 * DAY).toISOString(), high, now).value, 1);
  assert.equal(freshness(new Date(now - 30 * DAY).toISOString(), high, now).outdated, false);
  const old = freshness(new Date(now - 3 * 365 * DAY).toISOString(), high, now);
  assert.equal(old.outdated, true);
  assert.ok(old.value < 0.5);
  // The same age is fine for a low-sensitivity topic.
  assert.equal(freshness(new Date(now - 3 * 365 * DAY).toISOString(), cfg.freshnessWindowDays.low, now).outdated, false);
  const undated = freshness(undefined, high, now);
  assert.equal(undated.outdated, false);
  assert.equal(undated.value, 0.4);
  assert.equal(staleYearMention('As of 2019 the limit was 100 requests per hour.', now, high), 2019);
  assert.equal(staleYearMention('Updated in 2026 with new limits for everyone.', now, high), undefined);
});

test('conflict detection: numeric and polarity conflicts, agreement, and newer-source supersession', () => {
  const q = 'maximum upload size limit for the service';
  const a = extractClaims('A', 'The maximum upload size limit for the service is 100 megabytes per request.', q);
  const b = extractClaims('B', 'The maximum upload size limit for the service is 250 megabytes per request.', q);
  const same = extractClaims('C', 'The maximum upload size limit for the service is 100 megabytes per request today.', q);
  const dates = new Map<string, number | undefined>([['A', Date.parse('2020-01-01')], ['B', Date.parse('2025-06-01')]]);
  const numeric = compareClaims([...a, ...b], dates);
  assert.equal(numeric.conflicts.length, 1);
  assert.equal(numeric.conflicts[0]!.kind, 'numeric');
  assert.equal(numeric.conflicts[0]!.possiblySupersededSourceId, 'A', 'the older source is flagged as possibly superseded');
  const agree = compareClaims([...a, ...same]);
  assert.equal(agree.conflicts.length, 0);
  assert.equal(agree.agreements.length, 1);

  const pos = extractClaims('P', 'The legacy endpoint is supported for all customer accounts in production.', 'legacy endpoint supported accounts');
  const neg = extractClaims('N', 'The legacy endpoint is not supported for all customer accounts in production.', 'legacy endpoint supported accounts');
  const polarity = compareClaims([...pos, ...neg]);
  assert.equal(polarity.conflicts[0]?.kind, 'polarity');
  // Claims from one source never conflict with each other.
  assert.equal(compareClaims([...a, ...extractClaims('A', 'The maximum upload size limit for the service is 999 megabytes per request.', q)]).conflicts.length, 0);
});
