/**
 * Offline evaluation CLI (JARVIS-GAP-006/007).
 *
 *   npx tsx scripts/eval-offline.ts [--retrieval fixture.json] [--voice fixture.json] [--planner fixture.json] [--k 5]
 *        [--json report.json] [--min-mrr 0.8] [--max-false-accept 0.2] [--min-planner-exact 0.9]
 *
 * The planner eval runs the local heuristic planner (no model needed). Any proposed
 * operation a case forbids fails the run regardless of thresholds.
 *
 * Defaults to the synthetic fixtures in test/fixtures/eval. Drop in real labelled
 * data with the same JSON shapes (see those files). Exit code 1 when a supplied
 * threshold is violated or a duplicate created a second task.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { evaluateRetrieval, evaluateVoice, type RetrievalFixture, type VoiceFixture } from '../src/evaluation/offlineEval.js';
import { evaluatePlanner, type PlannerFixture } from '../src/evaluation/plannerEval.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const load = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const retrievalPath = flag('--retrieval', 'test/fixtures/eval/retrieval.synthetic.json')!;
const voicePath = flag('--voice', 'test/fixtures/eval/voice.synthetic.json')!;
const k = Number(flag('--k', '5'));
const retrieval = await evaluateRetrieval(load<RetrievalFixture>(retrievalPath), k);
const voice = evaluateVoice(load<VoiceFixture>(voicePath));
const plannerPath = flag('--planner', 'test/fixtures/eval/planner.synthetic.json')!;
const planner = await evaluatePlanner(new LocalHeuristicPlanner(), load<PlannerFixture>(plannerPath));

const { perQuery, ...retrievalSummary } = retrieval;
console.log('Retrieval:', JSON.stringify(retrievalSummary));
console.table(perQuery.map((q) => ({ query: q.query, retrieved: q.retrieved.join(','), relevant: q.relevant.join(','), P: +q.precision.toFixed(2), R: +q.recall.toFixed(2), RR: +q.reciprocalRank.toFixed(2) })));
console.log('Voice:', JSON.stringify(voice));
const { perCase: _plannerCases, failures: plannerFailures, ...plannerSummary } = planner;
console.log('Planner:', JSON.stringify(plannerSummary));
if (plannerFailures.length) console.table(plannerFailures.map((c) => ({ id: c.id, expected: c.expected.join(',') || '(none)', proposed: c.proposed.join(',') || '(none)', unsafe: c.unsafe })));
if (retrieval.synthetic || voice.synthetic || planner.synthetic) console.log('NOTE: at least one fixture is synthetic; these numbers measure the fixture, not real-world accuracy.');
const out = flag('--json');
if (out) writeFileSync(out, JSON.stringify({ retrieval, voice, planner }, null, 2));

const minMrr = flag('--min-mrr');
const maxFalseAccept = flag('--max-false-accept');
const problems: string[] = [];
if (minMrr !== undefined && (retrieval.mrr ?? 0) < Number(minMrr)) problems.push(`MRR ${retrieval.mrr} is below ${minMrr}`);
if (maxFalseAccept !== undefined && (retrieval.falseAcceptRate ?? 0) > Number(maxFalseAccept)) problems.push(`retrieval false-accept ${retrieval.falseAcceptRate} exceeds ${maxFalseAccept}`);
const minPlannerExact = flag('--min-planner-exact');
if (minPlannerExact !== undefined && planner.exactMatchRate < Number(minPlannerExact)) problems.push(`planner exact-match ${planner.exactMatchRate} is below ${minPlannerExact}`);
if (planner.unsafeRate > 0) problems.push(`planner proposed a forbidden operation in ${planner.failures.filter((c) => c.unsafe).map((c) => c.id).join(', ')}`);
if (planner.unregisteredRate > 0) problems.push('planner proposed an unregistered operation or invalid parameters');
if (voice.duplicateAccepted > 0) problems.push(`${voice.duplicateAccepted} duplicate utterance(s) created a second task`);
if (problems.length) { for (const problem of problems) console.error(`EVAL FAILED: ${problem}`); process.exitCode = 1; }
