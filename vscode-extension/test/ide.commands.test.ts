// TEMPORARY / TEST DATA: fictional commands and fake content only (E3:D4.20).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  BUILTIN_COMMANDS, CommandRegistry, describeNeeds, missingContext, parseCustomCommand, parseMentions, parseSlashInput, renderTemplate,
} from '../src/ide/commands/registry';

test('slash parser: id, args, case and non-commands', () => {
  assert.deepEqual(parseSlashInput('/explain what does this do'), { kind: 'slash', id: 'explain', args: 'what does this do' });
  assert.deepEqual(parseSlashInput('  /Fix'), { kind: 'slash', id: 'fix', args: '' });
  assert.deepEqual(parseSlashInput('/generate-tests for parser\nsecond line'), { kind: 'slash', id: 'generate-tests', args: 'for parser\nsecond line' });
  assert.deepEqual(parseSlashInput('hello /explain'), { kind: 'text', text: 'hello /explain' });
  assert.deepEqual(parseSlashInput('/ nothing'), { kind: 'text', text: '/ nothing' });
  assert.deepEqual(parseSlashInput('/'), { kind: 'text', text: '/' });
  assert.deepEqual(parseSlashInput('/usr/bin/env'), { kind: 'text', text: '/usr/bin/env' });
});

test('mentions: @file, @folder, @symbol, quoted values and trailing punctuation', () => {
  const parsed = parseMentions('compare @file:src/a.ts with @file:"my dir/b.ts", and @folder:lib. also @symbol:parseThing');
  assert.deepEqual(parsed.mentions, [
    { kind: 'file', value: 'src/a.ts' }, { kind: 'file', value: 'my dir/b.ts' }, { kind: 'folder', value: 'lib' }, { kind: 'symbol', value: 'parseThing' },
  ]);
  assert.equal(parsed.text, 'compare with , and . also');
  assert.deepEqual(parseMentions('no mentions @here').mentions, []);
});

test('the registry has every required built-in command and unique ids', () => {
  const required = ['explain', 'fix', 'review', 'refactor', 'test', 'generate-tests', 'document', 'optimize', 'security-check', 'search-code', 'git-diff', 'run', 'commit',
    'create-api', 'create-component', 'create-db', 'deploy', 'org-standards', 'architecture', 'coding-guidelines', 'security-policy', 'project-context', 'rag-search', 'knowledge-search'];
  const registry = new CommandRegistry();
  for (const id of required) {
    const command = registry.get(id);
    assert.ok(command, `missing /${id}`);
    assert.ok(command.description.length > 5);
  }
  assert.equal(new Set(BUILTIN_COMMANDS.map((c) => c.id)).size, BUILTIN_COMMANDS.length);
  assert.deepEqual(registry.suggest('/sec').map((c) => c.id), ['security-check', 'security-policy']);
  assert.equal(registry.get('EXPLAIN')?.id, 'explain');
});

test('commands that change files are edits, org commands answer only from sources, deploy never uses a model template', () => {
  const registry = new CommandRegistry();
  for (const id of ['create-api', 'create-component', 'create-db', 'generate-tests']) assert.equal(registry.get(id)!.kind, 'edits');
  for (const id of ['org-standards', 'architecture', 'coding-guidelines', 'security-policy', 'project-context']) {
    const command = registry.get(id)!;
    assert.equal(command.kind, 'org');
    assert.match(command.template, /ONLY from the organization sources/);
    assert.match(command.template, /do not invent/);
  }
  assert.equal(registry.get('deploy')!.template, '');
  assert.equal(registry.get('deploy')!.action, 'deploy');
  assert.equal(registry.get('git-diff')!.action, 'git-diff');
  assert.equal(registry.get('run')!.action, 'run');
  assert.equal(registry.get('commit')!.action, 'commit');
});

test('template rendering is single-pass: injected values are never re-expanded', () => {
  const out = renderTemplate('A {{args}} B {{code}} C {{unknown}}', { args: '{{code}}', code: 'x {{args}}' });
  assert.equal(out, 'A {{code}} B x {{args}} C ');
});

test('required context is checked and described', () => {
  const registry = new CommandRegistry();
  assert.deepEqual(missingContext(registry.get('explain')!, ['workspace']), ['file']);
  assert.deepEqual(missingContext(registry.get('explain')!, ['file']), []);
  assert.deepEqual(missingContext(registry.get('commit')!, ['file']), ['staged-diff']);
  assert.equal(describeNeeds(['file', 'staged-diff']), 'an open file and staged git changes');
});

test('custom .md commands: front-matter, requires, edits and defaults', () => {
  const reserved = new Set(BUILTIN_COMMANDS.map((c) => c.id));
  const full = parseCustomCommand('add-logging.md', '---\ndescription: Add logging\nrequires: [file, selection]\nedits: true\nhint: where\n---\nAdd structured logging to {{code}}\n', reserved);
  assert.equal(full.error, undefined);
  assert.deepEqual(full.command, {
    id: 'add-logging', description: 'Add logging', template: 'Add structured logging to {{code}}', requires: ['file', 'selection'], kind: 'edits', source: 'custom', hint: 'where',
  });
  const bare = parseCustomCommand('quick.md', 'Summarise {{args}}', reserved);
  assert.equal(bare.command!.kind, 'prompt');
  assert.match(bare.command!.description, /quick\.md/);
  assert.equal(parseCustomCommand('crlf.md', '---\r\ndescription: x\r\n---\r\nbody', reserved).command!.template, 'body');
  // Errors
  assert.match(parseCustomCommand('explain.md', 'x', reserved).error!, /built-in/);
  assert.match(parseCustomCommand('Bad Name.md', 'x', reserved).error!, /lower-case id/);
  assert.match(parseCustomCommand('empty.md', '---\ndescription: x\n---\n', reserved).error!, /empty/);
  assert.match(parseCustomCommand('bad-req.md', '---\nrequires: kernel\n---\nx', reserved).error!, /unknown requirement/);
  assert.match(parseCustomCommand('huge.md', 'x'.repeat(9000), reserved).error!, /longer than/);
});

test('registry loads custom commands, skips invalid ones, never overrides built-ins and reloads cleanly', () => {
  const registry = new CommandRegistry();
  const first = registry.loadCustom([
    { name: 'mine.md', content: 'Do {{args}}' },
    { name: 'fix.md', content: 'override attempt' },
    { name: 'broken.md', content: '' },
  ]);
  assert.deepEqual(first.added, ['mine']);
  assert.equal(first.errors.length, 2);
  assert.equal(registry.loadErrors.length, 2);
  assert.equal(registry.get('mine')!.source, 'custom');
  assert.equal(registry.get('fix')!.source, 'builtin');
  assert.ok(registry.suggest('/mi').some((c) => c.id === 'mine'));
  // A reload replaces the previous custom set.
  registry.loadCustom([{ name: 'other.md', content: 'x' }]);
  assert.equal(registry.get('mine'), undefined);
  assert.ok(registry.get('other'));
  assert.throws(() => registry.register({ ...BUILTIN_COMMANDS[0]!, source: 'custom' }), /already registered/);
});

test('bundled .md command templates parse as valid custom commands', () => {
  const dir = join(__dirname, '..', '..', 'templates', 'commands');
  const files = readdirSync(dir).filter((name) => name.endsWith('.md'));
  assert.ok(files.length >= 3);
  const registry = new CommandRegistry();
  const result = registry.loadCustom(files.map((name) => ({ name, content: readFileSync(join(dir, name), 'utf8') })));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(registry.get('pr-summary')!.requires, ['staged-diff']);
  assert.equal(registry.get('add-logging')!.kind, 'edits');
  assert.deepEqual(registry.get('add-logging')!.requires, ['file', 'selection']);
});
