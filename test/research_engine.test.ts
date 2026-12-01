import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AIMessage } from '../src/ai/aiProvider.js';
import { DEFAULT_CONFIG } from '../src/research/config.js';
import { ResearchEngine, type Generator } from '../src/research/engine.js';
import { AllowlistedFetcher, htmlToText, extractPageMeta, parseRobots, robotsAllows, FetchRefusedError, type FetchLike } from '../src/research/fetcher.js';
import { buildResearchProviders } from '../src/research/index.js';
import { OwnerUrlProvider, WebSearchProvider, outboundQuery, sniffUrl, type ResearchProvider } from '../src/research/providers.js';
import { ResearchSessionStore } from '../src/research/sessionStore.js';
import type { RawSource } from '../src/research/types.js';

const NOW = Date.parse('2026-11-25T00:00:00Z');
const iso = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();

// TEMPORARY / TEST DATA: fake providers and sources, no network.
function fakeProvider(sources: RawSource[], id = 'org-knowledge'): ResearchProvider {
  return { id, label: id, description: 'fake', defaultEnabled: true, external: false, cost: 'free', search: async () => ({ sources, notes: [] }) };
}

const QUESTION = 'What is the maximum upload size limit for the service?';
const DOC_A: RawSource = { id: 'a', providerId: 'org-knowledge', origin: 'org-document', title: 'Service limits (org)', updatedAt: iso(20),
  text: 'The maximum upload size limit for the service is 100 megabytes per request. Larger files must be split into parts.' };
const DOC_B: RawSource = { id: 'b', providerId: 'org-knowledge', origin: 'browsing', title: 'Forum thread', url: 'https://stackoverflow.com/questions/1', updatedAt: iso(2000),
  text: 'The maximum upload size limit for the service is 250 megabytes per request. Several users confirmed this behaviour.' };

function engine(sources: RawSource[], generate: Generator | null, store = new ResearchSessionStore()) {
  return new ResearchEngine({ config: () => DEFAULT_CONFIG, providers: [fakeProvider(sources)], store, generator: () => generate, now: () => NOW });
}

const answerWith = (text: string): Generator => async () => ({ text, model: 'fake-local' });

test('refuses without evidence and never calls the model', async () => {
  let called = 0;
  const gen: Generator = async () => { called += 1; return { text: 'Made up answer [1].', model: 'fake' }; };
  const session = await engine([], gen).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(session.status, 'insufficient');
  assert.equal(called, 0, 'the model must not be called without evidence');
  assert.equal(session.answer, undefined);
  assert.match(session.insufficientReason ?? '', /No sources/);
  // Sources that are irrelevant also count as no evidence.
  const unrelated: RawSource = { id: 'z', providerId: 'org-knowledge', origin: 'org-document', title: 'Cooking', text: 'Boil the pasta for nine minutes in salted water before draining it.' };
  const second = await engine([unrelated], gen).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(second.status, 'insufficient');
  assert.equal(called, 0);
});

test('answers from evidence with numbered citations, per-claim confidence and ranking', async () => {
  let prompt: AIMessage[] = [];
  const gen: Generator = async (messages) => { prompt = messages; return { text: 'The upload limit is 100 megabytes per request [1]. Larger files must be split into parts [1].', model: 'fake-local' }; };
  const session = await engine([DOC_A], gen).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(session.status, 'answered');
  assert.equal(session.answer?.model, 'fake-local');
  assert.equal(session.answer?.sentences.length, 2);
  for (const s of session.answer!.sentences) {
    assert.deepEqual(s.citations, [1]);
    assert.ok(s.confidence > 0 && s.confidence <= 1);
    assert.ok(['high', 'medium', 'low'].includes(s.level));
  }
  assert.equal(session.sources[0]!.tier, 4);
  assert.equal(session.sources[0]!.n, 1);
  assert.match(session.sources[0]!.score.explanation, /^Score \d+\/100/);
  // The model only ever sees evidence, delivered as data with the "only evidence" rule.
  assert.match(prompt[0]!.content, /ONLY the numbered evidence/);
  assert.match(prompt[1]!.content, /megabytes/);
});

test('invented citation numbers are stripped and an uncited answer is discarded', async () => {
  const strip = await engine([DOC_A], answerWith('The limit is 100 megabytes per request [1][7].')).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(strip.status, 'answered');
  assert.deepEqual(strip.answer!.sentences[0]!.citations, [1]);
  assert.ok(strip.answer!.sentences[0]!.flags.some((f) => /unknown citation/.test(f)));
  assert.ok(!/\[7\]/.test(strip.answer!.text));

  const invented = await engine([DOC_A], answerWith('The limit is 5 gigabytes according to the official site [9].')).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(invented.status, 'insufficient');
  assert.match(invented.insufficientReason ?? '', /no valid citations/);

  const uncited = await engine([DOC_A], answerWith('The limit is 100 megabytes per request.')).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(uncited.status, 'insufficient');

  const refused = await engine([DOC_A], answerWith('INSUFFICIENT_EVIDENCE')).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(refused.status, 'insufficient');
  assert.match(refused.insufficientReason ?? '', /insufficient/);
});

test('no local model: sources and scores are returned, the answer is refused', async () => {
  const session = await engine([DOC_A], null).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(session.status, 'insufficient');
  assert.equal(session.sources.length, 1);
  assert.match(session.insufficientReason ?? '', /local model/);
});

test('conflicting sources are detected, flagged and lower the cited confidence', async () => {
  const gen = answerWith('The maximum upload size limit for the service is 100 megabytes per request [1][2].');
  const session = await engine([DOC_A, DOC_B], gen).research({ query: QUESTION, deviceId: 'd1' });
  assert.equal(session.conflicts.length, 1);
  assert.equal(session.conflicts[0]!.kind, 'numeric');
  const forum = session.sources.find((s) => s.id === 'b')!;
  const org = session.sources.find((s) => s.id === 'a')!;
  assert.ok(org.score.total > forum.score.total, 'tier 4 organization source outranks a tier 7 forum');
  assert.equal(forum.outdated, true, 'a 2000-day-old source is outside the 1095-day medium window');
  assert.equal(session.answer!.sentences[0]!.level === 'high', false);
  assert.ok(session.answer!.sentences[0]!.flags.some((f) => /conflict/.test(f)));
});

test('validation by the owner boosts the score on the next research run', async () => {
  const store = new ResearchSessionStore();
  const first = await engine([DOC_A], answerWith('The limit is 100 megabytes per request [1].'), store).research({ query: QUESTION, deviceId: 'd1' });
  const before = first.sources[0]!.score.total;
  store.setValidation(first.sources[0]!, 'verified');
  const second = await engine([DOC_A], answerWith('The limit is 100 megabytes per request [1].'), store).research({ query: QUESTION, deviceId: 'd1' });
  assert.ok(second.sources[0]!.score.total > before);
  assert.equal(second.sources[0]!.validation, 'verified');
});

test('disabled providers and external sources are skipped; web search is off by default', async () => {
  const external: ResearchProvider = { ...fakeProvider([DOC_A], 'wikipedia'), external: true };
  const store = new ResearchSessionStore();
  const eng = new ResearchEngine({ config: () => DEFAULT_CONFIG, providers: [external, new WebSearchProvider()], store, generator: () => null, now: () => NOW });
  const local = await eng.research({ query: QUESTION, deviceId: 'd1', external: false });
  assert.equal(local.sources.length, 0);
  assert.ok(local.providersSkipped.some((p) => p.id === 'wikipedia' && /external/.test(p.reason)));
  assert.ok(local.providersSkipped.some((p) => p.id === 'web-search' && p.reason === 'disabled'));
  assert.equal(eng.providerStatus().find((p) => p.id === 'web-search')!.enabled, false);
  const providers = buildResearchProviders(() => DEFAULT_CONFIG, {});
  const status = new ResearchEngine({ config: () => DEFAULT_CONFIG, providers, store, generator: () => null }).providerStatus();
  assert.deepEqual(status.filter((p) => p.enabled).map((p) => p.id).sort(), ['browsing-pages', 'data-gov', 'official-docs', 'org-knowledge', 'owner-urls', 'wikidata', 'wikipedia']);
});

test('sessions are stored encrypted with history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-research-'));
  try {
    const token = 'x'.repeat(40);
    const file = join(dir, 'research.enc');
    const store = new ResearchSessionStore(file, token);
    const session = await engine([DOC_A], answerWith('The limit is 100 megabytes per request [1].'), store).research({ query: QUESTION, deviceId: 'd1' });
    const reopened = new ResearchSessionStore(file, token);
    assert.equal(reopened.get(session.id)?.query, QUESTION);
    assert.equal(reopened.list().length, 1);
    assert.throws(() => new ResearchSessionStore(file, 'y'.repeat(40)));
    assert.ok(!readFileSync(file, 'utf8').includes('megabytes'), 'session content is not stored in plain text');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- fetcher: allowlist, robots, size, no cookies ----------------
function fakeFetch(routes: Record<string, { status?: number; body?: string; type?: string; headers?: Record<string, string> }>, log: Array<{ url: string; init?: RequestInit }> = []): FetchLike {
  return async (input, init) => {
    log.push({ url: input, init });
    const route = routes[input];
    if (!route) return new Response('not found', { status: 404 });
    return new Response(route.body ?? '', { status: route.status ?? 200, headers: { 'content-type': route.type ?? 'text/html; charset=utf-8', ...(route.headers ?? {}) } });
  };
}

const fetcherFor = (fetchImpl: FetchLike, allow = ['docs.example.org'], extra: Partial<ConstructorParameters<typeof AllowlistedFetcher>[0]> = {}) =>
  new AllowlistedFetcher({ allowlist: () => allow, userAgent: DEFAULT_CONFIG.fetch.userAgent, timeoutMs: 2000, maxBytes: 1000, fetchImpl, ...extra });

test('fetcher refuses hosts that are not allowlisted without any network call', async () => {
  const log: Array<{ url: string }> = [];
  const f = fetcherFor(fakeFetch({}, log));
  await assert.rejects(() => f.fetchText('https://evil.example/page'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'not-allowlisted');
  await assert.rejects(() => f.fetchText('http://docs.example.org/page'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'not-allowlisted');
  assert.equal(log.length, 0);
});

test('fetcher honours robots.txt, sends no cookies or credentials, and uses a descriptive User-Agent without personal data', async () => {
  const log: Array<{ url: string; init?: RequestInit }> = [];
  const f = fetcherFor(fakeFetch({
    'https://docs.example.org/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\nAllow: /private/open\n' },
    'https://docs.example.org/guide': { body: '<html><title>Guide</title><body><p>Hello docs.</p></body></html>' },
    'https://docs.example.org/private/secret': { body: 'secret' },
    'https://docs.example.org/private/open': { body: 'open page' },
  }, log));
  const page = await f.fetchText('https://docs.example.org/guide');
  assert.match(page.body, /Hello docs/);
  await assert.rejects(() => f.fetchText('https://docs.example.org/private/secret'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'robots-disallowed');
  assert.equal((await f.fetchText('https://docs.example.org/private/open')).body, 'open page');
  assert.ok(!log.some((l) => l.url.endsWith('/private/secret')), 'a disallowed path is never requested');
  for (const call of log) {
    assert.equal(call.init?.credentials, 'omit');
    assert.equal(call.init?.redirect, 'manual');
    const headers = call.init?.headers as Record<string, string>;
    assert.equal(headers['User-Agent'], DEFAULT_CONFIG.fetch.userAgent);
    assert.ok(!('Cookie' in headers) && !('Authorization' in headers));
  }
  assert.ok(!/@|\\Users\\|home\//.test(DEFAULT_CONFIG.fetch.userAgent), 'no personal data in the User-Agent');
});

test('fetcher fails closed when robots.txt is unreadable, and caps size and content type', async () => {
  const unreadable = fetcherFor(fakeFetch({ 'https://docs.example.org/robots.txt': { status: 503 }, 'https://docs.example.org/a': { body: 'x' } }));
  await assert.rejects(() => unreadable.fetchText('https://docs.example.org/a'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'robots-unavailable');
  const f = fetcherFor(fakeFetch({
    'https://docs.example.org/big': { body: 'a'.repeat(5000), type: 'text/plain' },
    'https://docs.example.org/img': { body: 'PNG', type: 'image/png' },
  }));
  const big = await f.fetchText('https://docs.example.org/big');
  assert.equal(big.body.length, 1000);
  assert.equal(big.truncated, true);
  await assert.rejects(() => f.fetchText('https://docs.example.org/img'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'bad-content-type');
});

test('redirects are re-checked against the allowlist', async () => {
  const f = fetcherFor(fakeFetch({
    'https://docs.example.org/old': { status: 301, headers: { location: 'https://evil.example/landing' } },
    'https://docs.example.org/moved': { status: 301, headers: { location: '/new' } },
    'https://docs.example.org/new': { body: 'new page', type: 'text/plain' },
  }), ['docs.example.org'], { respectRobots: false });
  await assert.rejects(() => f.fetchText('https://docs.example.org/old'), (e: unknown) => e instanceof FetchRefusedError && e.reason === 'not-allowlisted');
  const moved = await f.fetchText('https://docs.example.org/moved');
  assert.equal(moved.body, 'new page');
  assert.equal(moved.url, 'https://docs.example.org/new');
});

test('the owner URL provider only fetches allowlisted URLs and reports the rest', async () => {
  const log: Array<{ url: string }> = [];
  const allow = ['docs.example.org'];
  const f = fetcherFor(fakeFetch({
    'https://docs.example.org/robots.txt': { status: 404 },
    'https://docs.example.org/page': { body: '<html><head><title>Upload limits</title><meta property="article:published_time" content="2026-10-01"></head><body><p>The maximum upload size limit for the service is 100 megabytes per request.</p></body></html>' },
  }, log), allow);
  const provider = new OwnerUrlProvider(f, () => allow);
  const result = await provider.search({ query: 'q', subQuestion: 'q', limit: 4, deviceId: 'd', ownerUrls: ['https://docs.example.org/page', 'https://evil.example/x', 'ftp://docs.example.org/x'] });
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0]!.title, 'Upload limits');
  assert.equal(result.sources[0]!.publishedAt, '2026-10-01T00:00:00.000Z');
  assert.equal(result.notes.length, 2);
  assert.ok(!log.some((l) => l.url.includes('evil.example')));
});

test('robots parsing, HTML extraction and outbound query hygiene', () => {
  const rules = parseRobots('User-agent: JARVIS-Research\nDisallow: /a\n\nUser-agent: *\nDisallow: /\n');
  assert.equal(robotsAllows(rules, DEFAULT_CONFIG.fetch.userAgent, '/b'), true, 'the specific group wins over *');
  assert.equal(robotsAllows(rules, DEFAULT_CONFIG.fetch.userAgent, '/a/x'), false);
  assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow: /*.json$\n'), 'Other/1', '/x.json'), false);
  assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow: /*.json$\n'), 'Other/1', '/x.json5'), true);
  assert.equal(htmlToText('<script>evil()</script><p>Hi &amp; bye</p><style>x{}</style>'), 'Hi & bye');
  assert.equal(extractPageMeta('<title> T </title><meta name="author" content="Ada">').author, 'Ada');
  assert.ok(!outboundQuery('how to use api_key=sk-abcdefghijklmnopqrstuvwxyz1234 with owner@example.com').match(/sk-abc|owner@/));
  assert.equal(sniffUrl({ content: 'URL: https://example.com/a\nbody', title: 't', sourceName: 's' }), 'https://example.com/a');
  assert.equal(sniffUrl({ content: 'body', title: 't', sourceName: 'page.txt' }), undefined);
});
