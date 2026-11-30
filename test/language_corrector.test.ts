import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correct, correctWithSecondOpinion, CorrectionFeedback, TerminologyStore, type LanguageModel } from '../src/language/index.js';
import { weightedDistance } from '../src/language/editDistance.js';

test('corrects the spec examples while preserving intent', () => {
  const a = correct('creat a new usr acount');
  assert.equal(a.corrected, 'Create a new user account');
  assert.deepEqual(a.changes.map((c) => c.from), ['creat', 'usr', 'acount']);
  assert.ok(a.changes.every((c) => c.confidence >= 0.7 && c.reason));
  assert.ok(a.confidence >= 0.7 && a.confidence <= 1);

  const b = correct('intgrate ollama wtih my ai');
  assert.equal(b.corrected, 'Integrate Ollama with my AI');
});

test('informal spellings and abbreviations are normalised', () => {
  assert.equal(correct('i dont know abt the recieve method, pls fix thx').corrected, "I don't know about the receive method, please fix thanks");
});

test('regular inflections are known words and are not mangled', () => {
  const text = 'The users created accounts and were running tests.';
  assert.equal(correct(text).corrected, text);
});

test('never changes code, quotes, URLs, paths, identifiers, numbers or acronyms', () => {
  const text = 'Run `creat usr` then see "acount wtih" at https://exmaple.com/pth/usr and ./srcc/usr.ts with getUsrAcount, user_acount, v2acount, 1234 and NASA.';
  const result = correct(text);
  assert.equal(result.corrected, text);
  assert.equal(result.changes.length, 0);
  assert.equal(correct("it's 'creat' fine").corrected, "It's 'creat' fine");
  assert.equal(correct(String.raw`open C:\Users\usr\acount.txt now`).corrected, String.raw`Open C:\Users\usr\acount.txt now`);
  assert.equal(correct('use --verbos and package.json').corrected, 'Use --verbos and package.json');
});

test('mid-sentence proper nouns and unknown names are left alone', () => {
  const text = 'Deploy kubectl with John and Maria using pagination.';
  assert.equal(correct(text).corrected, text);
});

test('low-confidence guesses pass through unchanged and are offered as did-you-mean', () => {
  const result = correct('please open tabk');
  assert.equal(result.corrected, 'Please open tabk');
  assert.equal(result.changes.filter((c) => c.from === 'tabk').length, 0);
  const suggestion = result.suggestions.find((s) => s.word === 'tabk');
  assert.ok(suggestion && suggestion.alternatives.length > 0);
  assert.ok(suggestion.alternatives.every((alt) => alt.confidence < 0.7));
  // A stricter threshold also stops higher-confidence fixes.
  assert.equal(correct('creat a thing', { threshold: 0.95, capitalize: false }).corrected, 'creat a thing');
});

test('keyboard adjacency and transposition make cheaper edits', () => {
  assert.ok(weightedDistance('tezt', 'test') < weightedDistance('tqst', 'test') + 0.01);
  assert.ok(weightedDistance('wtih', 'with') < 1);
  assert.ok(weightedDistance('account', 'acount') < 1);
});

test('learns from accepted and rejected corrections', () => {
  const feedback = new CorrectionFeedback();
  assert.equal(correct('please open tabk', { feedback }).corrected, 'Please open tabk');
  feedback.accept('tabk', 'task');
  const learned = correct('please open tabk', { feedback });
  assert.equal(learned.corrected, 'Please open task');
  assert.equal(learned.changes.find((c) => c.from === 'tabk')?.reason, 'learned');

  assert.equal(correct('the usr', { feedback }).corrected, 'The user');
  feedback.reject('usr', 'user');
  assert.equal(correct('the usr', { feedback }).corrected, 'The usr');
  assert.equal(correct('the usr', { feedback }).suggestions.length, 0);
  // Feedback persists through a slot.
  let stored: unknown;
  const slot = { read: () => stored as never, write: (v: never) => { stored = JSON.parse(JSON.stringify(v)); } };
  new CorrectionFeedback(slot).accept('flib', 'flob');
  assert.equal(correct('a flib', { feedback: new CorrectionFeedback(slot) }).corrected, 'A flob');
});

test('approved terminology takes precedence; pending terminology does not', () => {
  const terms = new TerminologyStore();
  const pending = terms.add({ term: 'Zenith', expansion: 'The reporting service' }, 'pending');
  assert.equal(correct('open zenth now', { terms }).corrected, 'Open zenth now');
  terms.approve(pending.id);
  assert.equal(correct('open zenth now', { terms }).corrected, 'Open Zenith now');
  // Known terms are never "corrected" away, and acronym casing is restored.
  terms.add({ term: 'EMS', expansion: 'Employee Management System' });
  assert.equal(correct('open the ems portal', { terms }).corrected, 'Open the EMS portal');
});

test('second opinion from the local model only applies to ambiguous words in short text', async () => {
  const calls: string[] = [];
  const model: LanguageModel = { complete: async (messages) => { calls.push(messages[1]!.content); return 'please open task'; } };
  const result = await correctWithSecondOpinion('please open tabk', {}, model);
  assert.equal(result.corrected, 'Please open task');
  assert.equal(result.changes.find((c) => c.from === 'tabk')?.reason, 'llm');
  // Nothing ambiguous: the model is not called.
  calls.length = 0;
  await correctWithSecondOpinion('hello there', {}, model);
  assert.equal(calls.length, 0);
  // A model that rewrites other words is ignored.
  const rogue: LanguageModel = { complete: async () => 'delete everything now' };
  assert.equal((await correctWithSecondOpinion('please open tabk', {}, rogue)).corrected, 'Please open tabk');
  // Long text never reaches the model.
  calls.length = 0;
  await correctWithSecondOpinion('please open tabk ' + 'word '.repeat(100), {}, model);
  assert.equal(calls.length, 0);
});
