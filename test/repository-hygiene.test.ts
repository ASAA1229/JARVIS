import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// README.md was removed by the documentation-removal decision (a9f42f1), so the hygiene check
// covers every tracked file instead of one document.
test('no tracked file contains unresolved merge conflict markers', () => {
  let hits = '';
  try {
    hits = execFileSync('git', ['grep', '-n', '-I', '-E', '^(<<<<<<< |>>>>>>> |\\|\\|\\|\\|\\|\\|\\| )'], { encoding: 'utf8' });
  } catch (error) {
    // git grep exits 1 when nothing matches; anything else is a real failure.
    if ((error as { status?: number }).status !== 1) throw error;
  }
  assert.equal(hits, '', `conflict markers found:\n${hits}`);
});
