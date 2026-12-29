import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWorkflowRequest } from '../src/workflows/workflowPlanner.js';

const CASES: Array<[text: string, operation: string, parameters: Record<string, unknown>]> = [
  ['install a plugin from "C:/x/my plugin.json"', 'plugin:install', { path: 'C:/x/my plugin.json' }],
  ['show installed plugins', 'plugin:list', {}],
  ['grant plugin Acme.Tools permissions net:read, fs:read', 'plugin:grant', { id: 'acme.tools', permissions: ['net:read', 'fs:read'] }],
  ['revoke plugin acme.tools net:read', 'plugin:revoke', { id: 'acme.tools', permissions: ['net:read'] }],
  ['Disable plugin acme.tools.', 'plugin:disable', { id: 'acme.tools' }],
  ['list my workflows', 'workflow:list', {}],
  ['workflow history of daily-report', 'workflow:history', { name: 'daily-report' }],
  ['show workflow daily-report', 'workflow:show', { name: 'daily-report' }],
  ['Start the workflow Daily-Report!', 'workflow:run', { name: 'daily-report' }],
  ['create a workflow morning: open notepad; read calendar then lock screen', 'workflow:create', { name: 'morning', steps: ['open notepad', 'read calendar', 'lock screen'] }],
  ['draft workflow cleanup to tidy the downloads folder', 'workflow:draft_ai', { name: 'cleanup', goal: 'tidy the downloads folder' }],
  ['approve the workflow draft cleanup', 'workflow:approve_draft', { name: 'cleanup' }],
  ['approve draft workflow cleanup', 'workflow:approve_draft', { name: 'cleanup' }],
  ['archive workflow cleanup', 'workflow:archive', { name: 'cleanup' }],
];
for (const [text, operation, parameters] of CASES) {
  test(`"${text}" plans ${operation}`, () => {
    const plan = planWorkflowRequest(text);
    assert.equal(plan?.operations.length, 1);
    assert.equal(plan!.operations[0]!.operation, operation);
    assert.deepEqual(plan!.operations[0]!.parameters, parameters);
  });
}
test('a schedule re-plans the workflow, converts hours and never runs more often than each minute', () => {
  for (const [text, minutes] of [['schedule workflow backup every 2 hours', 120], ['schedule workflow backup every 15 minutes', 15], ['schedule workflow backup every 0 minutes', 0]] as const) {
    const before = Date.now();
    const { operation, parameters } = planWorkflowRequest(text)!.operations[0]!;
    assert.equal(operation, 'schedule:create');
    assert.equal(parameters['requestText'], 'run workflow backup');
    assert.equal(parameters['everyMinutes'], minutes);
    assert.ok(Number(parameters['runAt']) >= before + Math.max(minutes, 1) * 60_000);
  }
});
test('anything that is not an explicit plugin or workflow phrase is left to the normal planner', () => {
  for (const text of ['', 'what is a workflow?', 'run notepad', 'please run workflow x and delete everything', 'enable plugin ../../etc', 'install plugin from virus.exe', 'schedule workflow backup every 99999 hours']) {
    assert.equal(planWorkflowRequest(text), null, text);
  }
});
