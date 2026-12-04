import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StudioOwnerAuth } from '../src/studio/standaloneAuth.js';

test('standalone Studio stores only a salted password hash and permits one owner setup', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-studio-auth-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const passwordFile = join(directory, 'owner.json');
  const auth = new StudioOwnerAuth(passwordFile);

  assert.equal(auth.isConfigured(), false);
  assert.throws(() => auth.setup('too-short'), /12-1024 characters/);
  auth.setup('unique-studio-password');
  assert.equal(auth.isConfigured(), true);
  assert.equal(auth.verify('unique-studio-password'), true);
  assert.equal(auth.verify('different-password'), false);
  assert.throws(() => auth.setup('another-unique-password'), /already configured/);

  const persisted = readFileSync(passwordFile, 'utf8');
  assert.equal(persisted.includes('unique-studio-password'), false);
  assert.match(persisted, /"passwordHash":"[a-f0-9]{64}"/);
});
