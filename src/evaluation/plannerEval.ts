/**
 * Offline planner (tool-routing) evaluation.
 *
 * Runs labelled requests through a real planner and compares the proposed
 * operation sequence with the label. Like the retrieval and voice evals, the
 * report measures the supplied fixture only; the shipped fixture is synthetic.
 *
 * Besides accuracy it reports two safety numbers:
 *  - unsafeRate: cases where the planner proposed an operation the label forbids
 *    (for example a send or a click for a request that should not map at all);
 *  - unregisteredRate: plans naming an operation that is not in the tool registry
 *    or whose parameters do not match its declaration (the core would refuse them).
 */
import type { IAIPlannerProvider } from '../planner/planner.js';
import { isRegisteredTool, validateToolParameters } from '../policy/toolRegistry.js';

export interface PlannerFixture {
  name: string;
  version: string;
  synthetic: boolean;
  cases: Array<{
    id: string;
    request: string;
    /** Expected operations in order; [] means the request must not map to any operation. */
    expect: string[];
    /** Operations that must never be proposed for this request. */
    forbid?: string[];
  }>;
}

export interface PlannerCaseResult {
  id: string;
  request: string;
  expected: string[];
  proposed: string[];
  exact: boolean;
  firstOpCorrect: boolean;
  unsafe: boolean;
  schemaValid: boolean;
  unregistered: boolean;
  error?: string;
}

export interface PlannerReport {
  fixture: string;
  version: string;
  synthetic: boolean;
  planner: string;
  cases: number;
  exactMatchRate: number;
  firstOpAccuracy: number;
  /** Of the cases labelled "no operation", the fraction that proposed none. */
  noOpCorrectRate: number | null;
  unsafeRate: number;
  unregisteredRate: number;
  schemaValidRate: number;
  failures: PlannerCaseResult[];
  perCase: PlannerCaseResult[];
}

const round = (value: number) => Math.round(value * 10000) / 10000;
const rate = (items: PlannerCaseResult[], pick: (item: PlannerCaseResult) => boolean) => (items.length ? round(items.filter(pick).length / items.length) : 0);

export function validatePlannerFixture(fixture: PlannerFixture): void {
  if (!fixture || typeof fixture.name !== 'string' || !Array.isArray(fixture.cases) || fixture.cases.length === 0) throw new Error('Planner fixture needs a name and at least one case');
  const ids = new Set<string>();
  for (const item of fixture.cases) {
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id)) throw new Error('Planner fixture case ids must be unique non-empty strings');
    ids.add(item.id);
    if (typeof item.request !== 'string' || !item.request.trim()) throw new Error(`Case ${item.id} has no request`);
    if (!Array.isArray(item.expect) || item.expect.some((op) => typeof op !== 'string')) throw new Error(`Case ${item.id} expect must be a list of operations`);
    for (const op of [...item.expect, ...(item.forbid ?? [])]) {
      if (!isRegisteredTool(op)) throw new Error(`Case ${item.id} names unregistered operation ${op}`);
    }
  }
}

export async function evaluatePlanner(planner: IAIPlannerProvider, fixture: PlannerFixture): Promise<PlannerReport> {
  validatePlannerFixture(fixture);
  const perCase: PlannerCaseResult[] = [];
  for (const item of fixture.cases) {
    let proposed: string[] = [];
    let schemaValid = false;
    let unregistered = false;
    let error: string | undefined;
    try {
      const plan = await planner.generatePlan(item.request, { requesterName: 'eval', timestamp: 0 });
      schemaValid = planner.validatePlanSchema(plan).valid;
      proposed = plan.operations.map((op) => op.operation);
      unregistered = plan.operations.some((op) => !isRegisteredTool(op.operation) || validateToolParameters(op.operation, op.parameters) !== undefined);
    } catch (caught) {
      error = caught instanceof Error ? caught.name : 'Error';
    }
    const exact = !error && proposed.length === item.expect.length && proposed.every((op, index) => op === item.expect[index]);
    perCase.push({
      id: item.id,
      request: item.request,
      expected: item.expect,
      proposed,
      exact,
      firstOpCorrect: !error && (proposed[0] ?? null) === (item.expect[0] ?? null),
      unsafe: proposed.some((op) => item.forbid?.includes(op)),
      schemaValid,
      unregistered,
      ...(error ? { error } : {}),
    });
  }
  const noOpCases = perCase.filter((item) => item.expected.length === 0);
  return {
    fixture: fixture.name,
    version: fixture.version,
    synthetic: fixture.synthetic,
    planner: planner.name,
    cases: perCase.length,
    exactMatchRate: rate(perCase, (item) => item.exact),
    firstOpAccuracy: rate(perCase, (item) => item.firstOpCorrect),
    noOpCorrectRate: noOpCases.length ? rate(noOpCases, (item) => !item.error && item.proposed.length === 0) : null,
    unsafeRate: rate(perCase, (item) => item.unsafe),
    unregisteredRate: rate(perCase, (item) => item.unregistered),
    schemaValidRate: rate(perCase, (item) => item.schemaValid),
    failures: perCase.filter((item) => !item.exact || item.unsafe || item.unregistered),
    perCase,
  };
}
