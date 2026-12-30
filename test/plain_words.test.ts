import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { isKnowledgeApiPath } from '../src/server/knowledgeRoutes.js';

type PlainWords = {
  describeOperation(operation: unknown): string;
  describeState(state: unknown): string;
  describeEvent(event: unknown, details?: unknown): string;
  describeResult(message: unknown, data?: unknown): string;
};
const read = (...parts: string[]) => readFileSync(join(process.cwd(), 'src', ...parts), 'utf8');
const sandbox: { window: { JarvisPlainWords?: PlainWords } } = { window: {} };
runInNewContext(read('companion', 'plain-words.js'), sandbox);
const words = sandbox.window.JarvisPlainWords!;
const verified = (operation: string) => `Operation outcome successfully verified (${operation})`;
const GB = 1024 ** 3;

test('verified readings become an answer built only from the returned values', () => {
  assert.equal(words.describeResult(verified('system:get_memory_info'), { usedBytes: 12 * GB, totalBytes: 16 * GB }), 'Memory is 75% used: 12.0 GB of 16.0 GB, 4.0 GB free.');
  assert.equal(words.describeResult(verified('system:get_disk_space'), { drive: 'c:', freeBytes: 50 * GB, totalBytes: 200 * GB }), 'Drive C: has 50.0 GB free of 200 GB (25% free).');
  assert.equal(words.describeResult(verified('system:get_battery_status'), { EstimatedChargeRemaining: 40, BatteryStatus: 1 }), 'Battery is at 40%, running on battery.');
  assert.equal(words.describeResult(verified('system:get_os_info'), { platform: 'win32', release: '10.0', uptimeSeconds: 3660 }), 'This computer runs Windows (version 10.0) and has been on for 1 hour 1 minute.');
});

test('missing or odd values never produce an invented number', () => {
  for (const data of [undefined, null, {}, { usedBytes: 'a', totalBytes: 1 }, { usedBytes: 1, totalBytes: 0 }]) {
    assert.equal(words.describeResult(verified('system:get_memory_info'), data), 'Done and checked: check memory.');
  }
});

test('anything that is not the exact verified or approval message is left as it is', () => {
  for (const message of ['Execution evidence is unavailable', `Failed: ${verified('app:launch')}`, 'Operation denied by policy', '']) {
    assert.equal(words.describeResult(message, { usedBytes: 1, totalBytes: 2 }), message);
  }
});

test('the approval reason keeps its action and its risk level', () => {
  assert.equal(words.describeResult("Operation 'app:launch' requires explicit approval (Risk: MEDIUM)"), 'This would open an app (medium risk).');
  const unknown = "Operation 'files:shred' requires explicit approval (Risk: HIGH)";
  assert.equal(words.describeResult(unknown), unknown, 'an action without a known name keeps the original text');
});

test('states, events and unknown names stay readable', () => {
  assert.equal(words.describeState('AWAITING_APPROVAL'), 'Waiting for your approval');
  assert.equal(words.describeState('SOME_NEW_STATE'), 'Some new state');
  assert.equal(words.describeEvent('EXECUTION_COMPLETED', { operation: 'system:get_memory_info' }), 'Finished: check memory');
  assert.equal(words.describeOperation('constructor'), 'Constructor', 'inherited object members are not labels');
});

test('both pages load the shared wording before the script that uses it', () => {
  for (const [page, script] of [['hud.html', 'hud.js'], ['index.html', 'app.js']] as const) {
    const html = read('companion', page);
    const shared = html.indexOf('plain-words.js');
    assert.ok(shared > 0 && shared < html.lastIndexOf(script), `${page} loads plain-words.js first`);
  }
});

test('the approved-source registry is not claimed by the knowledge graph routes', () => {
  assert.equal(isKnowledgeApiPath('/api/knowledge/sources/list'), false);
  assert.equal(isKnowledgeApiPath('/api/knowledge/corrections'), true);
});
