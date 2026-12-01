// TEMPORARY / TEST DATA: fictional source files and fake credentials only (E3:D4.20).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { GitIgnore, IgnoreStack } from '../src/ide/index/gitignore';
import { WorkspaceIndex, chunkText, extractSymbols, tokenize } from '../src/ide/index/workspaceIndex';
import { deriveProfile, profileToEpisode, profileToText, validateProfile } from '../src/ide/profile';

function workspace(files: Record<string, string | Buffer>): string {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-ide-index-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test('gitignore matcher: wildcards, anchoring, directories, negation, nesting', () => {
  const ignore = new GitIgnore('# comment\n*.log\n/build\ndocs/*.tmp\nlogs/\n!keep.log\n**/cache/**\nsrc/**/gen\n');
  assert.equal(ignore.test('a.log', false), true);
  assert.equal(ignore.test('deep/dir/a.log', false), true);
  assert.equal(ignore.test('keep.log', false), false);
  assert.equal(ignore.test('build', true), true);
  assert.equal(ignore.test('src/build', true), undefined);
  assert.equal(ignore.test('docs/x.tmp', false), true);
  assert.equal(ignore.test('docs/sub/x.tmp', false), undefined);
  assert.equal(ignore.test('logs', true), true);
  assert.equal(ignore.test('logs', false), undefined);
  assert.equal(ignore.test('a/cache/b/c.txt', false), true);
  assert.equal(ignore.test('src/a/b/gen', true), true);
  const stack = new IgnoreStack().with('', '*.out\n').with('pkg', '!important.out\nsecret.txt\n');
  assert.equal(stack.isIgnored('pkg/a.out', false), true);
  assert.equal(stack.isIgnored('pkg/important.out', false), false);
  assert.equal(stack.isIgnored('other/secret.txt', false), false);
  assert.equal(stack.isIgnored('pkg/secret.txt', false), true);
});

test('tokenizer splits camelCase and snake_case and keeps the whole identifier', () => {
  const tokens = tokenize('parseConfigFile load_user_data the');
  for (const expected of ['parseconfigfile', 'parse', 'config', 'file', 'load_user_data', 'load', 'user', 'data']) assert.ok(tokens.includes(expected), expected);
  assert.ok(!tokens.includes('the'));
});

test('chunking respects line windows, overlap and caps', () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const chunks = chunkText(text, { chunkLines: 40, chunkOverlap: 6, chunkChars: 2400, maxChunksPerFile: 120 });
  assert.equal(chunks[0]!.start, 1);
  assert.equal(chunks[0]!.end, 40);
  assert.equal(chunks[1]!.start, 35);
  assert.equal(chunks.at(-1)!.end, 100);
  assert.equal(chunkText(text, { chunkLines: 10, chunkOverlap: 0, chunkChars: 2400, maxChunksPerFile: 3 }).length, 3);
});

test('symbols are extracted for common languages', () => {
  const names = extractSymbols('export async function loadUser() {}\nclass Repo {}\nexport const make = (a) => a;\ndef py_func(x):\nfunc goFunc() {}\ninterface Shape {}\nif (x) {\n').map((s) => s.name);
  assert.deepEqual(names, ['loadUser', 'Repo', 'make', 'py_func', 'goFunc', 'Shape']);
});

test('index walks the workspace honouring .gitignore, exclude settings, binaries and secret files', async () => {
  const root = workspace({
    '.gitignore': 'ignored/\n*.generated.ts\n',
    'src/app.ts': 'export function startServer() { return 1; }\n',
    'src/util.ts': 'export const helper = () => 2;\n',
    'ignored/hidden.ts': 'export const hidden = 1;\n',
    'src/a.generated.ts': 'export const gen = 1;\n',
    '.env': 'API_TOKEN=supersecretvalue123\n',
    '.env.local': 'DB_PASSWORD=supersecretvalue123\n',
    'config/server.pem': '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
    'config/id_rsa': 'private',
    'Token.txt': 'tok',
    'credentials.json': '{"k":1}',
    'node_modules/pkg/index.js': 'module.exports = 1;\n',
    'out/built.js': 'x\n',
    'assets/logo.png': Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]),
    'data/blob.dat': Buffer.from([1, 2, 0, 3, 4]),
    'big/huge.ts': 'x'.repeat(300_000),
    'custom/skipme/file.ts': 'export const skipped = 1;\n',
    'docs/notes.md': '# Notes\nsome notes\n',
  });
  try {
    const index = new WorkspaceIndex(root, { excludePaths: () => ['skipme'] });
    const result = await index.refresh();
    const files = index.filePaths();
    assert.deepEqual(files, ['.gitignore', 'docs/notes.md', 'src/app.ts', 'src/util.ts']);
    assert.equal(result.added, 4);
    for (const secret of ['.env', '.env.local', 'config/server.pem', 'config/id_rsa', 'Token.txt', 'credentials.json']) assert.ok(!files.includes(secret), secret);
    // Secret content must not be searchable either.
    assert.deepEqual(index.search('supersecretvalue123'), []);
    assert.deepEqual(index.search('hidden'), []);
    const skipped = index.stats().skipped;
    assert.ok(skipped['protected'] >= 5 && skipped['too-large'] === 1 && skipped['binary'] >= 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('index ranks relevant chunks first (BM25) and reads chunk text back from disk', async () => {
  const root = workspace({
    'src/auth/login.ts': 'export function authenticateUser(password: string) {\n  return verifyPassword(password);\n}\n',
    'src/billing/invoice.ts': 'export function createInvoice(total: number) {\n  return { total };\n}\n',
    'src/misc/notes.ts': '// authenticate later\nexport const x = 1;\n',
    'README.md': 'Invoices and billing documentation for the invoice module.\n',
  });
  try {
    const index = new WorkspaceIndex(root);
    await index.refresh();
    const auth = index.search('authenticate user login');
    assert.equal(auth[0]!.path, 'src/auth/login.ts');
    const invoice = index.search('invoice billing');
    assert.ok(['src/billing/invoice.ts', 'README.md'].includes(invoice[0]!.path));
    assert.ok(invoice[0]!.score >= invoice.at(-1)!.score);
    assert.deepEqual(index.search('zzzznotpresent'), []);
    const text = await index.readRange('src/auth/login.ts', 1, 2);
    assert.match(text!, /authenticateUser/);
    assert.equal(await index.readRange('.env', 1, 1), undefined);
    assert.deepEqual(index.findSymbols('authenticateuser').map((s) => s.path), ['src/auth/login.ts']);
    assert.deepEqual(index.filesUnder('src/billing'), ['src/billing/invoice.ts']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('incremental refresh and per-file update touch only what changed', async () => {
  const root = workspace({ 'a.ts': 'export const alpha = 1;\n', 'b.ts': 'export const beta = 2;\n' });
  try {
    const index = new WorkspaceIndex(root);
    await index.refresh();
    index.dirty = false;
    const again = await index.refresh();
    assert.deepEqual(again, { added: 0, updated: 0, removed: 0 });
    assert.equal(index.dirty, false);
    // Save: new content for a.ts
    writeFileSync(join(root, 'a.ts'), 'export const gamma = 3;\nexport function omegaThing() {}\n');
    assert.equal(await index.updateFile('a.ts'), 'updated');
    assert.deepEqual(index.search('alpha'), []);
    assert.equal(index.search('omegathing')[0]!.path, 'a.ts');
    assert.ok(index.dirty);
    // New file via update, then deleted on disk and found by refresh.
    writeFileSync(join(root, 'c.ts'), 'export const delta = 4;\n');
    assert.equal(await index.updateFile('c.ts'), 'added');
    unlinkSync(join(root, 'b.ts'));
    const swept = await index.refresh();
    assert.equal(swept.removed, 1);
    assert.deepEqual(index.search('beta'), []);
    assert.deepEqual(index.filePaths(), ['a.ts', 'c.ts']);
    // A saved file that becomes secret-bearing is refused and dropped.
    writeFileSync(join(root, '.env'), 'TOKEN=abcdef123456\n');
    assert.equal(await index.updateFile('.env'), 'skipped');
    assert.equal(index.hasFile('.env'), false);
    // mtime-only change is picked up by refresh.
    const future = new Date(Date.now() + 5000);
    writeFileSync(join(root, 'c.ts'), 'export const epsilon = 5;\n');
    utimesSync(join(root, 'c.ts'), future, future);
    assert.equal((await index.refresh()).updated, 1);
    assert.equal(index.search('epsilon')[0]!.path, 'c.ts');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('caps: file count, chunk count and serialized size', async () => {
  const root = workspace(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.ts`, `export const v${i} = ${i};\n`])));
  try {
    const capped = new WorkspaceIndex(root, { limits: { maxFiles: 5 } });
    await capped.refresh();
    assert.equal(capped.filePaths().length, 5);
    assert.ok(capped.stats().skipped['file-cap'] >= 7);
    const chunky = new WorkspaceIndex(root, { limits: { maxTotalChunks: 4 } });
    await chunky.refresh();
    assert.ok(chunky.stats().chunks <= 4);
    const tiny = new WorkspaceIndex(root, { limits: { maxSerializedBytes: 100 } });
    await tiny.refresh();
    assert.throws(() => tiny.serialize(), /larger than the allowed size/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('serialize/load round-trips, rejects other roots and drops protected paths from a tampered file', async () => {
  const root = workspace({ 'src/a.ts': 'export function roundTrip() {}\n' });
  try {
    const index = new WorkspaceIndex(root);
    await index.refresh();
    const saved = index.serialize();
    assert.ok(!saved.includes('export function roundTrip'), 'chunk text must not be persisted');
    const restored = new WorkspaceIndex(root);
    assert.equal(restored.load(saved), true);
    assert.equal(restored.search('roundtrip')[0]!.path, 'src/a.ts');
    assert.equal(new WorkspaceIndex(root + '-other').load(saved), false);
    assert.equal(new WorkspaceIndex(root).load('{not json'), false);
    const tampered = JSON.parse(saved) as { files: Record<string, unknown> };
    tampered.files['.env'] = tampered.files['src/a.ts'];
    const guarded = new WorkspaceIndex(root);
    guarded.load(JSON.stringify(tampered));
    assert.equal(guarded.hasFile('.env'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('project profile: style signals, editable validation and a pending-episode with no source code', async () => {
  const files: Record<string, string> = {
    'package.json': '{"dependencies":{"react":"18","express":"4"},"devDependencies":{"vitest":"1"}}',
    'README.md': '# demo\n',
  };
  for (let i = 0; i < 12; i += 1) {
    files[`src/components/userCard${i}.tsx`] = `import React from 'react';\n\nexport function renderCard${i}(userName) {\n  const fullName = 'x';\n  return fullName;\n}\n\nexport class UserCard${i} {}\n`;
    files[`src/components/userCard${i}.test.tsx`] = `import { test } from 'vitest';\ntest('works', () => {});\n`;
  }
  const root = workspace(files);
  try {
    const index = new WorkspaceIndex(root);
    await index.refresh();
    const { promises: fs } = await import('node:fs');
    const symbols = index.filePaths().flatMap((path) => (index.fileInfo(path)?.symbols ?? []).map((s) => ({ ...s, path })));
    const profile = await deriveProfile({
      workspace: 'demo', files: index.filePaths(), symbols, now: () => new Date('2026-01-01T00:00:00Z'),
      readText: (path) => fs.readFile(join(root, path), 'utf8').catch(() => undefined),
    });
    assert.equal(profile.languages[0]!.name, 'TypeScript');
    assert.ok(profile.frameworks.includes('React') && profile.frameworks.includes('Express'));
    assert.equal(profile.testing.framework, 'vitest');
    assert.match(profile.testing.layout, /next to the code/);
    assert.equal(profile.naming.files, 'camelCase');
    assert.equal(profile.naming.functions, 'camelCase');
    assert.equal(profile.naming.classes, 'PascalCase');
    assert.equal(profile.formatting.indent, '2 spaces');
    assert.equal(profile.formatting.quotes, 'single');
    assert.match(profileToText(profile), /Frameworks: Express, React/);
    // The user can edit it; invalid shapes are refused.
    const edited = validateProfile({ ...profile, frameworks: ['React', 'MyInternalKit'], notes: ['We always use named exports.'] });
    assert.deepEqual(edited.profile!.frameworks, ['React', 'MyInternalKit']);
    assert.ok(validateProfile({ version: 2 }).error);
    assert.ok(validateProfile({ version: 1 }).error);
    const episode = profileToEpisode(edited.profile!, new Date('2026-01-01T00:00:00Z'));
    assert.equal(episode.source, 'jarvis-ide-profile');
    assert.equal(episode.steps.length, 0);
    assert.equal(episode.assistantGenerated, false);
    assert.match(episode.prompt!, /MyInternalKit/);
    assert.doesNotMatch(JSON.stringify(episode), /renderCard|import React/);
    assert.equal(profileToEpisode(edited.profile!, new Date()).id, episode.id, 'stable id makes re-sending idempotent');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
