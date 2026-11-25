import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';
import { createRepository, DriverNotApprovedError } from '../src/storage/externalBackends.js';
import { MIGRATIONS } from '../src/storage/migrations.js';

const TOKEN = 'storage-owner-token-0123456789abcdef-xyz';

function tempDir() { return mkdtempSync(join(tmpdir(), 'jarvis-storage-')); }

test('sqlite repository CRUD, filters and counts', () => {
  const repo = new SqliteRepository({ path: ':memory:', ownerControlToken: TOKEN });
  repo.memoryItems.put({ id: 'a', layer: 'long_term', content: 'alpha', status: 'approved', createdAt: 1, updatedAt: 1, project: 'p1' });
  repo.memoryItems.put({ id: 'b', layer: 'preference', content: 'beta', status: 'pending', createdAt: 2, updatedAt: 2 });
  assert.equal(repo.memoryItems.get('a')?.content, 'alpha');
  assert.equal(repo.memoryItems.count(), 2);
  assert.deepEqual(repo.memoryItems.list({ where: { layer: 'preference' } }).map((r) => r.id), ['b']);
  assert.deepEqual(repo.memoryItems.list({ where: { project: null } }).map((r) => r.id), ['b']);
  repo.memoryItems.put({ id: 'a', layer: 'long_term', content: 'alpha2', status: 'approved', createdAt: 1, updatedAt: 3 });
  assert.equal(repo.memoryItems.get('a')?.content, 'alpha2');
  assert.equal(repo.memoryItems.count(), 2);
  assert.throws(() => repo.memoryItems.list({ where: { 'content; DROP TABLE x': 'a' } }), /not an indexed field/);
  assert.equal(repo.memoryItems.delete('a'), true);
  assert.equal(repo.memoryItems.delete('a'), false);
  assert.equal(repo.memoryItems.deleteWhere({ layer: 'preference' }), 1);
  repo.close();
});

test('sensitive columns are encrypted at rest and bound to their row', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'jarvis.sqlite');
    const repo = new SqliteRepository({ path, ownerControlToken: TOKEN });
    repo.memoryItems.put({ id: 'x', layer: 'long_term', content: 'ZEPHYR-PLAINTEXT-MARKER', status: 'approved', createdAt: 1, updatedAt: 1 });
    repo.learningEvents.put({ id: 'e', kind: 'verified_fact', text: 'EVENT-PLAINTEXT-MARKER', processed: 0, createdAt: 1 });
    repo.close();
    for (const name of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, name)).toString('latin1');
      assert.equal(bytes.includes('ZEPHYR-PLAINTEXT-MARKER'), false);
      assert.equal(bytes.includes('EVENT-PLAINTEXT-MARKER'), false);
    }
    // A different owner token cannot read the rows.
    const other = new SqliteRepository({ path, ownerControlToken: 'a-completely-different-owner-token-0123456789' });
    assert.throws(() => other.memoryItems.get('x'));
    other.close();
    // Ciphertext moved to another row id fails authentication.
    const raw = new DatabaseSync(path);
    const body = (raw.prepare('SELECT body FROM memory_items WHERE id = ?').get('x') as { body: string }).body;
    raw.prepare('UPDATE memory_items SET id = ? WHERE id = ?').run('moved', 'x');
    raw.close();
    const again = new SqliteRepository({ path, ownerControlToken: TOKEN });
    assert.ok(body.startsWith('enc1.'));
    assert.throws(() => again.memoryItems.get('moved'));
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('migrations are versioned, ordered and idempotent', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'm.sqlite');
    const first = new SqliteRepository({ path, ownerControlToken: TOKEN, migrations: MIGRATIONS.slice(0, 1) });
    assert.equal(first.schemaVersion(), 1);
    first.memoryItems.put({ id: 'keep', layer: 'project', content: 'survives', status: 'approved', createdAt: 1, updatedAt: 1 });
    first.close();
    const second = new SqliteRepository({ path, ownerControlToken: TOKEN });
    assert.equal(second.schemaVersion(), MIGRATIONS.length);
    assert.equal(second.memoryItems.get('keep')?.content, 'survives');
    second.close();
    const third = new SqliteRepository({ path, ownerControlToken: TOKEN });
    assert.equal(third.schemaVersion(), MIGRATIONS.length);
    third.close();
    const broken = [...MIGRATIONS, { version: 99, name: 'bad', sql: 'CREATE TABLE nope (' }];
    assert.throws(() => new SqliteRepository({ path, ownerControlToken: TOKEN, migrations: broken }), /Migration 99/);
    const check = new SqliteRepository({ path, ownerControlToken: TOKEN });
    assert.equal(check.schemaVersion(), MIGRATIONS.length);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('backup copies the database (still encrypted) and export is decrypted', () => {
  const dir = tempDir();
  try {
    const repo = new SqliteRepository({ path: join(dir, 'a.sqlite'), ownerControlToken: TOKEN });
    repo.memoryItems.put({ id: 'x', layer: 'organizational', content: 'BACKUP-MARKER', status: 'approved', createdAt: 1, updatedAt: 1 });
    const backup = repo.backup(join(dir, 'b.sqlite'));
    assert.ok(backup.bytes > 0);
    assert.equal(readFileSync(backup.path).toString('latin1').includes('BACKUP-MARKER'), false);
    assert.throws(() => repo.backup(join(dir, 'b.sqlite')), /already exists/);
    const restored = new SqliteRepository({ path: backup.path, ownerControlToken: TOKEN });
    assert.equal(restored.memoryItems.get('x')?.content, 'BACKUP-MARKER');
    restored.close();
    const bundle = repo.exportAll();
    assert.equal(bundle.memoryItems[0]?.content, 'BACKUP-MARKER');
    assert.equal(bundle.schemaVersion, MIGRATIONS.length);
    repo.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('requires a long owner token', () => {
  assert.throws(() => new SqliteRepository({ path: ':memory:', ownerControlToken: 'short' }), /owner control token/);
});

test('postgres, mysql and sqlserver backends report that the driver is not approved', () => {
  for (const backend of ['postgres', 'mysql', 'sqlserver'] as const) {
    assert.throws(() => createRepository({ backend, path: 'postgres://localhost/x', ownerControlToken: TOKEN }), (error: unknown) => {
      assert.ok(error instanceof DriverNotApprovedError);
      assert.match(error.message, /driver not approved/i);
      assert.match(error.message, /owner-approved driver dependency/);
      assert.equal(error.code, 'driver_not_approved');
      return true;
    });
  }
});
