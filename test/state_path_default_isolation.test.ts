import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Regression: a service built with a relocated audit log but no state path must not create ./data/workflows.json.
test('service with only an audit path does not write the default ./data state files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'jarvis-iso-cwd-')); // TEST DATA
  const root = resolve(import.meta.dirname, '..');
  const service = pathToFileURL(join(root, 'src', 'core', 'service.ts')).href;
  const planner = pathToFileURL(join(root, 'src', 'planner', 'planner.ts')).href;
  const script = [
    `import { JarvisCoreService } from ${JSON.stringify(service)};`,
    `import { LocalHeuristicPlanner } from ${JSON.stringify(planner)};`,
    `new JarvisCoreService(new LocalHeuristicPlanner(), ${JSON.stringify(join(cwd, 'audit.log'))});`,
  ].join('\n');
  const file = join(cwd, 'probe.mts');
  writeFileSync(file, script);
  const loader = pathToFileURL(join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const result = spawnSync(process.execPath, ['--import', loader, file], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(cwd, 'data', 'workflows.json')), false);
  assert.equal(existsSync(join(cwd, 'data', 'audit.log')), false);
});
