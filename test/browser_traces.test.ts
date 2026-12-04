// TEMPORARY / TEST DATA: fictional pages and fake credentials only (E3:D4.21).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTrace, citationSpans, deriveRecipes, matchRecipes, RunTracker, traceId, validateFeedback, TraceValidationError, type Run, type StoredTrace } from '../src/browser/traces.js';

const FAKE_SECRET = 'sk-' + 'ant-zzzzzzzzzzzzzzzzzzzzzz9876';
const PAGE = 'Overview\nThe quokka gadget has two power modes. It is sold in Norway.\nPricing\nThe gadget costs forty crowns per month for everyone. Contact sales@example.org for details.';

function run(extra: Partial<Run> = {}): Run {
  return {
    id: 'a'.repeat(16), keyId: 'k1', startedAt: '2026-11-01T00:00:00.000Z', action: 'chat', at: 0,
    query: `How much does the quokka gadget cost? reach me at me@example.org ${FAKE_SECRET}`,
    sources: [
      { url: 'https://shop.example.org/gadget?ref=mail#price', title: 'Quokka gadget', text: PAGE, headings: ['Overview', 'Pricing'], extraction: ['text'], fromSession: false },
      { url: 'https://other.example.org/news', title: 'News', text: 'Unrelated news about weather today.', headings: [], extraction: ['tables'], fromSession: true },
    ],
    response: 'The gadget costs forty crowns per month [1]. Email sales@example.org.',
    ...extra,
  };
}

test('trace shape: ordered sources without query/fragment, citation spans with sections, char counts', () => {
  const trace = buildTrace(run());
  assert.equal(trace.schemaVersion, 1);
  assert.equal(trace.source, 'browser');
  assert.deepEqual(trace.sources.map((s) => [s.order, s.url, s.extraction[0], s.fromSession]), [[1, 'https://shop.example.org/gadget', 'text', false], [2, 'https://other.example.org/news', 'tables', true]]);
  assert.equal(trace.sources[0]!.chars, PAGE.length);
  assert.equal(trace.citations.length, 1);
  const span = trace.citations[0]!;
  assert.equal(span.source, 1);
  assert.equal(span.section, 'Pricing');
  assert.equal(PAGE.slice(span.start, span.end), 'The gadget costs forty crowns per month for everyone.');
  assert.equal(trace.rating, undefined);
});

test('trace redaction: query, response, quotes and corrections never carry secrets or emails', () => {
  const trace = buildTrace(run({ sources: [{ url: 'https://a.example.org/', title: 'A', text: `Your key is ${FAKE_SECRET} and the gadget costs forty crowns per month.`, headings: [], extraction: ['text'], fromSession: false }] }));
  const wire = JSON.stringify(trace);
  assert.equal(wire.includes(FAKE_SECRET), false);
  assert.equal(wire.includes('me@example.org'), false);
  assert.equal(wire.includes('sales@example.org'), false);
  const fb = validateFeedback({ rating: 'bad', correction: `It is 40 crowns. ${FAKE_SECRET}` });
  assert.equal(fb.correction!.includes(FAKE_SECRET), false);
  assert.throws(() => validateFeedback({}), TraceValidationError);
  assert.throws(() => validateFeedback({ rating: 'meh' }), TraceValidationError);
  assert.throws(() => validateFeedback({ correction: 'x'.repeat(9000) }), TraceValidationError);
});

test('citation spans ignore out-of-range markers and unsupported sentences', () => {
  assert.deepEqual(citationSpans('Something entirely different [1]. Also [9].', [{ text: PAGE, headings: [] }]), []);
  assert.equal(traceId('abc'), traceId('abc'));
  assert.notEqual(traceId('abc'), traceId('abd'));
});

test('run tracker binds runs to their key and expires them', () => {
  const tracker = new RunTracker(1000, 2);
  tracker.put(run(), 0);
  assert.ok(tracker.get('a'.repeat(16), 'k1', 500));
  assert.equal(tracker.get('a'.repeat(16), 'k2', 500), undefined, 'another key cannot claim the run');
  assert.equal(tracker.get('a'.repeat(16), 'k1', 5000), undefined, 'expired');
});

test('recipes derive from approved traces only (good or corrected), and match similar queries', () => {
  const episode = buildTrace(run());
  const stored = (id: string, status: StoredTrace['status'], extra: Partial<StoredTrace['episode']> = {}): StoredTrace => ({ id, receivedAt: '', status, keyId: 'k1', episode: { ...episode, ...extra } });
  assert.equal(deriveRecipes([stored('1', 'pending', { rating: 'good' })]).length, 0, 'pending is never a recipe');
  assert.equal(deriveRecipes([stored('2', 'rejected', { rating: 'good' })]).length, 0);
  assert.equal(deriveRecipes([stored('3', 'approved', { rating: 'bad' })]).length, 0, 'bad without a correction is not a recipe');
  const recipes = deriveRecipes([stored('4', 'approved', { rating: 'good' }), stored('5', 'approved', { rating: 'bad', correction: '1. Open pricing\n2. Read the monthly price\n3. Answer in crowns' })]);
  assert.equal(recipes.length, 1, 'same query pattern merges');
  const recipe = recipes[0]!;
  assert.equal(recipe.traces, 2);
  assert.equal(recipe.intent, 'how');
  assert.deepEqual(recipe.usefulSources, [{ host: 'shop.example.org', extraction: ['text'], sections: ['Pricing'] }]);
  assert.equal(recipe.answerShape.format, 'steps');
  assert.equal(recipe.answerShape.fromCorrection, true);
  assert.match(recipe.label, /^recipe:how /);
  assert.deepEqual(matchRecipes(recipes, 'How much is the quokka gadget per month?', 'chat').map((r) => r.id), [recipe.id]);
  assert.deepEqual(matchRecipes(recipes, 'Weather tomorrow in Lima', 'chat'), []);
});
