// Guard: the test suite must not leave files in ./data (the owner's real state folder).
//   node scripts/check-data-dir.mjs snapshot   record the current listing (before the suite)
//   node scripts/check-data-dir.mjs verify     fail if the listing gained entries (after the suite)
// Nothing is ever deleted here; leaked names are only reported.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const dataDir = resolve(process.cwd(), 'data');
const snapshotFile = join(tmpdir(), `jarvis-data-guard-${createHash('sha256').update(dataDir).digest('hex').slice(0, 12)}.json`);
const listing = () => (existsSync(dataDir) ? readdirSync(dataDir).sort() : []);

const mode = process.argv[2];
if (mode === 'snapshot') {
  writeFileSync(snapshotFile, JSON.stringify(listing()));
} else if (mode === 'verify') {
  if (!existsSync(snapshotFile)) { console.error('data guard: no snapshot to compare with'); process.exit(2); }
  const before = new Set(JSON.parse(readFileSync(snapshotFile, 'utf8')));
  const leaked = listing().filter((name) => !before.has(name));
  if (leaked.length) {
    console.error(`data guard: the test suite left ${leaked.length} new file(s) in ./data. Tests must use mkdtempSync(join(tmpdir(), ...)):`);
    for (const name of leaked.slice(0, 50)) console.error('  ' + name);
    process.exit(1);
  }
  console.log('data guard: ./data unchanged by the test suite');
} else {
  console.error('usage: check-data-dir.mjs snapshot|verify');
  process.exit(2);
}
