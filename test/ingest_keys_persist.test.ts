import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MAX_BACKOFF_MS, renameWithRetry } from '../src/core/atomicRename.js';
import { IngestKeyStore, PERSIST_RENAME_ATTEMPTS } from '../src/learning/ingestKeys.js';

/** Windows EPERM on rename in IngestKeyStore.persist(): retries, unique temporaries, cleanup and data preservation. */
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.tmp'));
const errno = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code, syscall: 'rename' });

test('renameWithRetry retries transient EPERM on Windows with bounded back-off, then succeeds', () => {
  const sleeps: number[] = [];
  let calls = 0;
  renameWithRetry('a.tmp', 'a', 6, { platform: 'win32', sleep: (ms) => sleeps.push(ms), rename: () => { calls += 1; if (calls < 4) throw errno('EPERM'); } });
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [15, 30, 45]);
});

test('renameWithRetry gives up after the attempt limit and rethrows the original error', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    let calls = 0;
    const sleeps: number[] = [];
    assert.throws(() => renameWithRetry('a.tmp', 'a', PERSIST_RENAME_ATTEMPTS, { platform: 'win32', sleep: (ms) => sleeps.push(ms), rename: () => { calls += 1; throw errno(code); } }), (e: NodeJS.ErrnoException) => e.code === code);
    assert.equal(calls, PERSIST_RENAME_ATTEMPTS);
    assert.equal(sleeps.length, PERSIST_RENAME_ATTEMPTS - 1);
    assert.ok(sleeps.every((ms) => ms <= MAX_BACKOFF_MS), 'no single wait exceeds the cap');
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 3000, 'total back-off stays bounded (under 3 seconds)');
  }
});

test('renameWithRetry does not retry permanent errors or non-Windows platforms', () => {
  let calls = 0;
  assert.throws(() => renameWithRetry('a.tmp', 'a', 6, { platform: 'win32', sleep: () => undefined, rename: () => { calls += 1; throw errno('ENOENT'); } }));
  assert.equal(calls, 1);
  calls = 0;
  assert.throws(() => renameWithRetry('a.tmp', 'a', 6, { platform: 'linux', sleep: () => undefined, rename: () => { calls += 1; throw errno('EPERM'); } }));
  assert.equal(calls, 1);
});

test('persist preserves every change across reloads and leaves no temporary files', () => {
  const dir = tmp('jarvis-ingest-persist-');
  try {
    const path = join(dir, 'ingest-keys.json');
    const store = new IngestKeyStore(path);
    const a = store.create('alpha');
    const b = store.create('beta', 30);
    for (let i = 0; i < 25; i += 1) store.recordUsage(a.key.id, i % 5 !== 0);
    store.revoke('beta');
    const reloaded = new IngestKeyStore(path).list();
    assert.equal(reloaded.length, 2);
    assert.deepEqual(reloaded.find((k) => k.id === a.key.id)?.usage.accepted, 20);
    assert.deepEqual(reloaded.find((k) => k.id === a.key.id)?.usage.rejected, 5);
    assert.ok(reloaded.find((k) => k.id === b.key.id)?.revokedAt);
    assert.ok(new IngestKeyStore(path).authenticate(a.ingestKey));
    assert.deepEqual(leftovers(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a permanent rename failure throws, removes its temporary file and hands out no key', () => {
  const dir = tmp('jarvis-ingest-permanent-');
  try {
    const path = join(dir, 'ingest-keys.json');
    mkdirSync(join(path, 'occupied'), { recursive: true }); // a non-empty directory can never be replaced by a file
    const store = new IngestKeyStore(join(dir, 'other.json'));
    // Point a fresh store at the blocked path without loading it (load() would read the directory).
    Object.defineProperty(store, 'path', { value: path });
    assert.throws(() => (store as unknown as { persist(): void }).persist());
    assert.deepEqual(leftovers(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent writers in separate processes never corrupt the store or leave temporary files', async () => {
  const dir = tmp('jarvis-ingest-concurrent-');
  try {
    const path = join(dir, 'ingest-keys.json');
    new IngestKeyStore(path).create('seed');
    const worker = resolve(import.meta.dirname, 'helpers', 'ingestKeyWorker.ts');
    const runs = Array.from({ length: 4 }, (_, i) => run(process.execPath, ['--import', 'tsx', worker, path, String(i), '15']));
    let reads = 0;
    let readerDone = false;
    const reader = (async () => {
      while (!readerDone) {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { schemaVersion: number; keys: unknown[] };
        assert.equal(parsed.schemaVersion, 1, 'readers only ever see a complete store');
        reads += 1;
        // A realistic outside reader (sync client, indexer). A reader polling every few milliseconds can hold the target
        // open almost continuously, which no bounded synchronous retry can outlast; that case fails closed instead.
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    const results = await Promise.all(runs);
    readerDone = true;
    await reader;
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    assert.ok(reads > 0);
    const final = new IngestKeyStore(path).list();
    assert.ok(final.some((k) => k.name === 'seed'));
    assert.deepEqual(leftovers(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Real Windows sharing violation: .NET opens the file without FileShare.Delete, as OneDrive, the indexer or antivirus can.
const windowsSkip = process.platform === 'win32' ? false : 'Windows sharing-violation behaviour only';

async function holdLock(path: string, ms: number): Promise<ChildProcess> {
  const ps = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$f=[System.IO.File]::Open('${path.replace(/'/g, "''")}','Open','Read','Read'); 'locked'; Start-Sleep -Milliseconds ${ms}; $f.Close()`]);
  await new Promise<void>((resolveLock, reject) => { ps.stdout!.once('data', () => resolveLock()); ps.once('error', reject); ps.once('exit', (c) => reject(new Error(`lock holder exited ${c}`))); });
  return ps;
}

test('a briefly held Windows lock (EPERM on rename) is retried and the write lands', { skip: windowsSkip }, async () => {
  const dir = tmp('jarvis-ingest-lock-');
  try {
    const path = join(dir, 'ingest-keys.json');
    const store = new IngestKeyStore(path);
    store.create('before');
    const holder = await holdLock(path, 150);
    const { key } = store.create('during');
    await new Promise((r) => holder.once('exit', r));
    assert.deepEqual(new IngestKeyStore(path).list().map((k) => k.name).sort(), ['before', 'during']);
    assert.equal(key.name, 'during');
    assert.deepEqual(leftovers(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a lock held past the retry budget fails closed: EPERM, original data intact, no temporary file', { skip: windowsSkip }, async () => {
  const dir = tmp('jarvis-ingest-lock-long-');
  try {
    const path = join(dir, 'ingest-keys.json');
    const store = new IngestKeyStore(path);
    const kept = store.create('kept');
    const before = readFileSync(path, 'utf8');
    const holder = await holdLock(path, 3000);
    try {
      assert.throws(() => store.create('lost'), (e: NodeJS.ErrnoException) => e.code === 'EPERM' && e.syscall === 'rename');
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.deepEqual(leftovers(dir), []);
      assert.deepEqual(store.list().map((k) => k.name), ['kept'], 'the unsaved change is discarded on reload');
    } finally { await new Promise((r) => holder.once('exit', r)); }
    store.create('after');
    assert.deepEqual(new IngestKeyStore(path).list().map((k) => k.name).sort(), ['after', 'kept']);
    assert.ok(new IngestKeyStore(path).authenticate(kept.ingestKey));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function run(cmd: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('exit', (code) => resolveRun({ code, stderr }));
  });
}
