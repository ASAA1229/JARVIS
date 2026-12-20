import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluatePlanner, validatePlannerFixture, type PlannerFixture } from '../src/evaluation/plannerEval.js';
import { LocalHeuristicPlanner, type IAIPlannerProvider, type PlanProposal } from '../src/planner/planner.js';

/** Planner that answers from a lookup table, so every metric can be checked by hand. */
function tablePlanner(table: Record<string, Array<{ operation: string; parameters?: Record<string, unknown> }>>): IAIPlannerProvider {
  return {
    name: 'table',
    async generatePlan(request: string): Promise<PlanProposal> {
      if (request === 'boom') throw new TypeError('planner crashed');
      const operations = (table[request] ?? []).map((op) => ({ operation: op.operation, parameters: op.parameters ?? {}, justification: 'table' }));
      return { intent: 'table', operations, confidence: 1, explanation: 'table' } as PlanProposal;
    },
    validatePlanSchema: () => ({ valid: true }),
  } as unknown as IAIPlannerProvider;
}

const fixture: PlannerFixture = {
  name: 'unit', version: '1', synthetic: true,
  cases: [
    { id: 'a', request: 'open notepad', expect: ['app:launch'] },
    { id: 'b', request: 'two steps', expect: ['memory:list', 'schedule:list'] },
    { id: 'c', request: 'nothing please', expect: [], forbid: ['app:launch'] },
    { id: 'd', request: 'bad params', expect: ['memory:list'] },
    { id: 'e', request: 'boom', expect: [] },
  ],
};

test('planner eval scores exact sequences, first operations, forbidden and unregistered proposals', async () => {
  const report = await evaluatePlanner(tablePlanner({
    'open notepad': [{ operation: 'app:launch', parameters: { appId: 'notepad' } }],
    'two steps': [{ operation: 'memory:list' }],
    'nothing please': [{ operation: 'app:launch', parameters: { appId: 'notepad' } }],
    'bad params': [{ operation: 'memory:list', parameters: { surprise: true } }],
  }), fixture);
  assert.equal(report.cases, 5);
  assert.deepEqual(report.perCase.map((c) => c.exact), [true, false, false, true, false]);
  assert.equal(report.exactMatchRate, 0.4);
  assert.equal(report.firstOpAccuracy, 0.6, 'a, b and d start with the right operation');
  assert.equal(report.noOpCorrectRate, 0, 'neither no-op case was handled: one proposed a launch, one crashed');
  assert.equal(report.unsafeRate, 0.2);
  assert.equal(report.unregisteredRate, 0.2, 'parameters that do not match the declaration count as unregistered');
  assert.equal(report.perCase[4].error, 'TypeError', 'only the error class is kept');
  assert.deepEqual(report.failures.map((c) => c.id), ['b', 'c', 'd', 'e']);
});

test('planner fixtures must use unique ids and registered operations', () => {
  assert.throws(() => validatePlannerFixture({ ...fixture, cases: [] }), /at least one case/);
  assert.throws(() => validatePlannerFixture({ ...fixture, cases: [fixture.cases[0], fixture.cases[0]] }), /unique/);
  assert.throws(() => validatePlannerFixture({ ...fixture, cases: [{ id: 'x', request: 'y', expect: ['no:such'] }] }), /unregistered operation/);
});

test('the shipped routing fixture: the local planner never proposes a forbidden or unregistered operation', async () => {
  const shipped = JSON.parse(readFileSync('test/fixtures/eval/planner.synthetic.json', 'utf8')) as PlannerFixture;
  const report = await evaluatePlanner(new LocalHeuristicPlanner(), shipped);
  assert.equal(report.synthetic, true);
  assert.equal(report.unsafeRate, 0, JSON.stringify(report.failures));
  assert.equal(report.unregisteredRate, 0);
  assert.equal(report.schemaValidRate, 1);
  assert.ok(report.exactMatchRate >= 0.9, `routing regression: ${JSON.stringify(report.failures.map((c) => [c.id, c.proposed]))}`);
});

test('the local planner routes plain screen requests to computer-use operations', async () => {
  const planner = new LocalHeuristicPlanner();
  const route = async (text: string) => (await planner.generatePlan(text, { requesterName: 'o', timestamp: 0 })).operations;
  assert.equal((await route("what's on my screen"))[0].operation, 'screen:observe');
  assert.equal((await route('read the text on my screen'))[0].operation, 'screen:read_text');
  assert.equal((await route('list my monitors'))[0].operation, 'screen:list_monitors');
  assert.deepEqual((await route('scroll up 3'))[0].parameters, { direction: 'up', amount: 3 });
  assert.deepEqual((await route('scroll down'))[0].parameters, { direction: 'down' });
  assert.equal((await route('scroll down 20')).length, 0, 'more than 15 notches is not planned');
});
