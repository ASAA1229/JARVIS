import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ./data is the owner's real state folder. Tests must write to mkdtempSync(join(tmpdir(), ...)) instead.
// The runtime half of this guard is scripts/check-data-dir.mjs (snapshot before, verify after `npm test`).
test('no test writes its state or audit files under ./data', () => {
  const dir = join(process.cwd(), 'test');
  const offenders: string[] = [];
  const pattern = /(mkdtempSync\(\s*['"`]\.?\/?data[\\/])|(['"`]\.\/data\/test[-_])/;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.ts') || name === 'data_dir_guard.test.ts') continue;
    const lines = readFileSync(join(dir, name), 'utf8').split('\n');
    lines.forEach((line, index) => { if (pattern.test(line)) offenders.push(`${name}:${index + 1}`); });
  }
  assert.deepEqual(offenders, [], `Tests must use mkdtempSync(join(tmpdir(), ...)), not ./data: ${offenders.join(', ')}`);
});
