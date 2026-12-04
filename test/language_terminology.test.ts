import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EncryptedJsonFile } from '../src/memory/encryptedJsonFile.js';
import {
  extractFromConversation, extractFromEpisodes, extractFromRegistry, extractFromRepoNames, extractFromText, extractRepeatedNames,
  TermError, TerminologyStore,
} from '../src/language/index.js';
import type { TermFile } from '../src/language/terminology.js';

test('learns "X = Y" definitions and parenthesised acronyms as candidates', () => {
  const equals = extractFromText('In this project EMS = Employee Management System and we deploy it weekly.', { source: 'conversation' });
  assert.deepEqual(equals.map((c) => [c.term, c.expansion]), [['EMS', 'Employee Management System']]);

  const forward = extractFromText('The Customer Relationship Manager (CRM) is slow today.', { source: 'conversation' });
  assert.deepEqual(forward.map((c) => [c.term, c.expansion]), [['CRM', 'Customer Relationship Manager']]);

  const reverse = extractFromText('We use QA (Quality Assurance) here.', { source: 'conversation' });
  assert.deepEqual(reverse.map((c) => [c.term, c.expansion]), [['QA', 'Quality Assurance']]);

  const means = extractFromText('HRMS means Human Resource Management System.', { source: 'conversation' });
  assert.equal(means[0]?.term, 'HRMS');

  // Code and arithmetic are not definitions; code spans are skipped.
  assert.equal(extractFromText('x = y + 1 and `EMS = Something Else Entirely`', { source: 'conversation' }).length, 0);
});

test('conversation learning reads user messages only; repo names, registry and episodes are sources', () => {
  const fromChat = extractFromConversation([
    { role: 'assistant', content: 'FAQ = Frequently Asked Questions' },
    { role: 'user', content: 'PO = Purchase Order' },
  ]);
  assert.deepEqual(fromChat.map((c) => c.term), ['PO']);

  const names = extractFromRepoNames(['employee-management-system', 'jarvis', 'JarvisCore']);
  assert.ok(names.some((n) => n.term === 'employee-management-system' && n.expansion === 'Employee Management System' && n.project === 'employee-management-system'));
  assert.ok(names.some((n) => n.term === 'EMS'));
  assert.ok(names.some((n) => n.term === 'JarvisCore' && n.expansion === 'Jarvis Core'));

  const registry = extractFromRegistry([{ name: 'ASAA', fullName: 'Ascent Systems And Analytics', aliases: ['the org'] }]);
  assert.equal(registry[0]?.scope, 'org');
  assert.deepEqual(registry[0]?.synonyms, ['the org']);

  const episodes = extractFromEpisodes([
    { id: 'e1', status: 'approved', episode: { workspace: String.raw`C:\code\payroll`, prompt: 'TPS = Tax Processing Service is broken' } },
    { id: 'e2', status: 'pending', episode: { workspace: String.raw`C:\code\payroll`, prompt: 'ABC = Alpha Beta Charlie' } },
  ]);
  assert.deepEqual(episodes.map((e) => [e.term, e.scope, e.project]), [['TPS', 'project', 'payroll']]);

  const repeated = extractRepeatedNames(['we like BrightPath. Then BrightPath again', 'use BrightPath daily and Sunrise Portal', 'Sunrise Portal'], { source: 'conversation' });
  assert.deepEqual(repeated.map((r) => r.term), ['BrightPath']);
});

test('approval gate: pending terms are never used for interpretation', () => {
  const store = new TerminologyStore();
  const result = store.ingest(extractFromText('EMS = Employee Management System', { source: 'conversation' }));
  assert.equal(result.added, 1);
  const [candidate] = store.list({ status: 'pending' });
  assert.equal(candidate?.status, 'pending');
  assert.equal(store.lookup('EMS'), undefined);
  assert.equal(store.resolve('EMS'), undefined);
  assert.deepEqual(store.words(), []);
  assert.deepEqual(store.expand('Open the EMS dashboard').annotations, []);

  store.approve(candidate!.id);
  const found = store.lookup('EMS');
  assert.equal(found?.term.expansion, 'Employee Management System');
  const expanded = store.expand('Open the EMS dashboard and the EMS report', {}, { record: true });
  assert.equal(expanded.annotations.length, 2);
  assert.equal(expanded.expanded, 'Open the EMS (Employee Management System) dashboard and the EMS report');
  assert.equal(store.get(candidate!.id)?.usageCount, 2);
  // Acronyms are case-sensitive so the ordinary word "ems" is not annotated.
  assert.equal(store.expand('the ems word').annotations.length, 0);
});

test('synonyms map to the term; repeats count; rejected candidates are not proposed again', () => {
  const store = new TerminologyStore();
  store.add({ term: 'EMS', expansion: 'Employee Management System', synonyms: ['employee portal'] });
  const hit = store.expand('Please open the Employee Portal');
  assert.equal(hit.annotations[0]?.term, 'EMS');
  assert.equal(hit.annotations[0]?.viaSynonym, true);

  const candidate = { term: 'PO', expansion: 'Purchase Order', source: 'conversation' };
  assert.equal(store.ingest([candidate]).added, 1);
  assert.equal(store.ingest([candidate]).added, 0);
  const pending = store.list({ status: 'pending' })[0]!;
  assert.equal(pending.usageCount, 2);
  assert.equal(store.reject(pending.id), true);
  assert.equal(store.ingest([candidate]).added, 0);
  assert.equal(store.list().length, 1);
  assert.throws(() => store.add({ term: 'EMS', expansion: 'Employee Management System' }), TermError);
  assert.throws(() => store.add({ term: '', expansion: 'x' }), TermError);
  assert.throws(() => store.add({ term: 'X', expansion: 'y', scope: 'project' }), TermError);
});

test('the same acronym resolves differently per project', () => {
  const store = new TerminologyStore();
  store.add({ term: 'EMS', expansion: 'Employee Management System', scope: 'project', project: 'hr-portal' });
  store.add({ term: 'EMS', expansion: 'Event Management Service', scope: 'project', project: 'ticketing' });
  store.add({ term: 'EMS', expansion: 'Emergency Medical Services', scope: 'org' });

  assert.equal(store.lookup('EMS', { project: 'hr-portal' })?.term.expansion, 'Employee Management System');
  assert.equal(store.lookup('EMS', { project: 'ticketing' })?.term.expansion, 'Event Management Service');
  assert.equal(store.lookup('EMS', { project: 'other' })?.term.expansion, 'Emergency Medical Services');
  assert.equal(store.lookup('EMS')?.term.expansion, 'Emergency Medical Services');
  assert.equal(store.expand('EMS is down', { project: 'ticketing' }).annotations[0]?.expansion, 'Event Management Service');
  assert.equal(store.expand('EMS is down', { project: 'hr-portal' }).expanded, 'EMS (Employee Management System) is down');
  // The broader org meaning stays visible as an alternative; other projects' terms do not leak.
  assert.ok(store.lookup('EMS', { project: 'hr-portal' })!.alternatives.some((t) => t.expansion === 'Emergency Medical Services'));
  assert.ok(!store.lookup('EMS', { project: 'hr-portal' })!.alternatives.some((t) => t.expansion === 'Event Management Service'));
});

test('approve-all with undo token', () => {
  let now = 1_000;
  const store = new TerminologyStore(undefined, () => now);
  store.add({ term: 'AA', expansion: 'Alpha Alpha' }, 'pending');
  store.add({ term: 'BB', expansion: 'Beta Beta' }, 'pending');
  const kept = store.add({ term: 'CC', expansion: 'Gamma Gamma' });
  const { approved, undoToken } = store.approveAll();
  assert.equal(approved, 2);
  assert.equal(store.list({ status: 'approved' }).length, 3);
  assert.equal(store.list({ status: 'pending' }).length, 0);
  assert.deepEqual(store.undo(undoToken), { reverted: 2 });
  assert.deepEqual(store.list({ status: 'pending' }).map((t) => t.term).sort(), ['AA', 'BB']);
  assert.equal(store.get(kept.id)?.status, 'approved');
  assert.throws(() => store.undo(undoToken), TermError);
  // Expired tokens are refused.
  const second = store.approveAll();
  now += 31 * 60 * 1000;
  assert.throws(() => store.undo(second.undoToken), TermError);
});

test('terms persist in an encrypted file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-terms-'));
  try {
    const slot = () => new EncryptedJsonFile<TermFile>(join(dir, 'terms.enc'), 'owner-control-token-for-language-tests-0001', 'jarvis-language-terms');
    new TerminologyStore(slot()).add({ term: 'EMS', expansion: 'Employee Management System' });
    assert.equal(new TerminologyStore(slot()).lookup('EMS')?.term.expansion, 'Employee Management System');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
