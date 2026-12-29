import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { RepoConnection } from '../src/developer/repoRegistry.js';
import { readRepoFile } from '../src/developer/repoTools.js';

const dir = mkdtempSync(join(tmpdir(), 'jarvis-repo-read-'));
const repo = { name: 'fixture', path: dir } as RepoConnection;
after(() => rmSync(dir, { recursive: true, force: true }));

describe('readRepoFile', () => {
  it('returns a small file whole', async () => {
    writeFileSync(join(dir, 'small.txt'), 'hello\n');
    assert.deepEqual(await readRepoFile(repo, 'small.txt'), { path: 'small.txt', content: 'hello\n', truncated: false, bytes: 6 });
  });

  it('returns an empty file', async () => {
    writeFileSync(join(dir, 'empty.txt'), '');
    assert.deepEqual(await readRepoFile(repo, 'empty.txt'), { path: 'empty.txt', content: '', truncated: false, bytes: 0 });
  });

  it('is not truncated at exactly 64 KiB and is one byte later', async () => {
    writeFileSync(join(dir, 'exact.txt'), 'a'.repeat(65536));
    writeFileSync(join(dir, 'over.txt'), 'a'.repeat(65537));
    const exact = await readRepoFile(repo, 'exact.txt');
    const over = await readRepoFile(repo, 'over.txt');
    assert.deepEqual([exact.content.length, exact.truncated, exact.bytes], [65536, false, 65536]);
    assert.deepEqual([over.content.length, over.truncated, over.bytes], [65536, true, 65537]);
  });

  it('refuses folders, binary files and missing files', async () => {
    mkdirSync(join(dir, 'folder'));
    writeFileSync(join(dir, 'binary.dat'), Buffer.from([65, 0, 66]));
    await assert.rejects(readRepoFile(repo, 'folder'));
    await assert.rejects(readRepoFile(repo, 'binary.dat'), /binary/);
    await assert.rejects(readRepoFile(repo, 'missing.txt'));
  });
});
