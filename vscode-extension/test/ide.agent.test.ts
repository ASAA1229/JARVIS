// TEMPORARY / TEST DATA: fictional files, fake commands and fake credentials only (E3:D4.20).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DEFAULT_AGENT_LIMITS, runAgent, type AgentDeps } from '../src/ide/agent/loop';
import { planChanges, type PlannedChange } from '../src/ide/diff/editPlan';
import { deployDocCandidates, deployStepsFromPackageJson, extractDeploySteps } from '../src/ide/deploy';
import { ORG_FILES, TOPIC_SOURCES, findOrgRoots, formatOrgContext, readOrgSources } from '../src/ide/orgSources';
import { SseParser } from '../src/ide/jarvisClient';

const FAKE_KEY = 'sk-' + 'a1b2c3d4e5f6g7h8i9j0k1l2';
const reply = (edits: unknown[], commands: Array<{ command: string }> = []) => '```jarvis-edits\n' + JSON.stringify({ plan: ['do it'], edits, commands }) + '\n```';
const modify = (path: string) => ({ path, action: 'modify', changes: [{ find: 'old', replace: 'new' }] });

interface Harness { deps: AgentDeps; log: string[]; prompts: string[]; applied: string[][]; ran: string[]; asked: string[] }

function harness(options: {
  replies: string[];
  files?: Record<string, string>;
  accept?: (changes: PlannedChange[]) => string[];
  approve?: (command: string) => boolean;
  exitCode?: (command: string, call: number) => number;
  output?: string;
}): Harness {
  const files = options.files ?? { 'src/a.ts': 'old', 'src/b.ts': 'old', '.env': 'old' };
  const h: Harness = { deps: undefined as unknown as AgentDeps, log: [], prompts: [], applied: [], ran: [], asked: [] };
  let call = 0;
  h.deps = {
    async ask(prompt) { h.prompts.push(prompt); return options.replies[Math.min(call++, options.replies.length - 1)]!; },
    planChanges: (plan) => planChanges(plan, async (path) => files[path], []),
    async reviewChanges(changes) { return (options.accept ?? ((c) => c.filter((x) => !x.error).map((x) => x.path)))(changes); },
    async applyChanges(changes) { h.applied.push(changes.map((c) => c.path)); },
    async approveCommand(command) { h.asked.push(command.command); return (options.approve ?? (() => true))(command.command); },
    async runCommand(command) { h.ran.push(command); return { exitCode: (options.exitCode ?? (() => 0))(command, h.ran.length), output: options.output ?? 'boom' }; },
    excludes: () => [],
    report: (message) => h.log.push(message),
  };
  return h;
}

test('nothing is applied or run until the user accepts: rejecting all edits stops before any command', async () => {
  const h = harness({ replies: [reply([modify('src/a.ts')], [{ command: 'npm test' }])], accept: () => [] });
  const result = await runAgent('task', h.deps);
  assert.equal(result.status, 'rejected');
  assert.deepEqual(h.applied, []);
  assert.deepEqual(h.ran, []);
  assert.deepEqual(h.asked, []);
});

test('per-file acceptance: only accepted, valid files are applied; protected and failing files never are', async () => {
  const h = harness({
    replies: [reply([modify('src/a.ts'), modify('src/b.ts'), modify('.env'), modify('src/missing.ts')])],
    accept: (changes) => changes.map((c) => c.path).filter((p) => p !== 'src/b.ts'), // even the user "accepting" .env / missing must not apply them
  });
  const result = await runAgent('task', h.deps);
  assert.deepEqual(h.applied, [['src/a.ts']]);
  assert.deepEqual(result.applied, ['src/a.ts']);
  assert.equal(result.status, 'completed');
});

test('every command needs its own approval; a refusal skips only that command', async () => {
  const h = harness({
    replies: [reply([modify('src/a.ts')], [{ command: 'npm run lint' }, { command: 'npm test' }, { command: 'git status' }])],
    approve: (command) => command !== 'npm test',
  });
  const result = await runAgent('task', h.deps);
  assert.deepEqual(h.asked, ['npm run lint', 'npm test', 'git status']);
  assert.deepEqual(h.ran, ['npm run lint', 'git status']);
  assert.deepEqual(result.skippedCommands, ['npm test']);
});

test('commands naming secret files are refused without even asking', async () => {
  const h = harness({ replies: [reply([modify('src/a.ts')], [{ command: 'cat .env' }, { command: 'npm test' }])] });
  const result = await runAgent('task', h.deps);
  assert.deepEqual(h.asked, ['npm test']);
  assert.deepEqual(result.skippedCommands, ['cat .env']);
  assert.ok(h.log.some((line) => /secret file/.test(line)));
});

test('a failing test loops back with redacted output, at most 3 fix iterations, asking before each new command', async () => {
  const h = harness({
    replies: [reply([modify('src/a.ts')], [{ command: 'npm test' }])],
    exitCode: () => 1,
    output: `FAIL key=${FAKE_KEY}\n` + 'x'.repeat(9000),
  });
  const result = await runAgent('task', h.deps);
  assert.equal(result.status, 'fix-limit');
  assert.equal(result.fixIterations, DEFAULT_AGENT_LIMITS.maxFixIterations);
  assert.equal(h.ran.length, 4, 'initial run + 3 fix attempts');
  assert.equal(h.asked.length, 4, 'every run was individually approved');
  assert.equal(h.prompts.length, 4);
  assert.ok(h.prompts.slice(1).every((p) => p.includes('npm test') && !p.includes(FAKE_KEY) && p.length < 6000));
});

test('a fix that makes the tests pass ends the loop as completed', async () => {
  const h = harness({
    replies: [reply([modify('src/a.ts')], [{ command: 'npm test' }]), reply([modify('src/b.ts')], [{ command: 'npm test' }])],
    exitCode: (_command, call) => (call === 1 ? 1 : 0),
  });
  const result = await runAgent('task', h.deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.fixIterations, 1);
  assert.deepEqual(h.applied, [['src/a.ts'], ['src/b.ts']]);
});

test('declining the retry command stops the loop; non-test commands never trigger a fix loop', async () => {
  const declined = harness({
    replies: [reply([modify('src/a.ts')], [{ command: 'npm test' }])],
    exitCode: () => 1,
    approve: (() => { let n = 0; return () => ++n === 1; })(),
  });
  const first = await runAgent('task', declined.deps);
  assert.equal(declined.ran.length, 1);
  assert.equal(first.status, 'completed', 'second plan has the same command, which the user declined');
  const other = harness({ replies: [reply([modify('src/a.ts')], [{ command: 'git status' }])], exitCode: () => 1 });
  const second = await runAgent('task', other.deps);
  assert.equal(second.fixIterations, 0);
  assert.equal(other.prompts.length, 1);
});

test('command and model-call caps hold', async () => {
  const many = harness({ replies: [reply([], Array.from({ length: 8 }, (_, i) => ({ command: `echo ${i}` })))] });
  const result = await runAgent('task', many.deps, { maxFixIterations: 3, maxCommands: 6, maxModelCalls: 5 });
  assert.equal(many.ran.length, 6);
  assert.equal(result.skippedCommands.length, 2);
  const bounded = harness({ replies: [reply([modify('src/a.ts')], [{ command: 'npm test' }])], exitCode: () => 1 });
  const capped = await runAgent('task', bounded.deps, { maxFixIterations: 99, maxCommands: 99, maxModelCalls: 2 });
  assert.equal(capped.status, 'model-limit');
  assert.equal(capped.modelCalls, 2);
});

test('a reply without a plan stops cleanly', async () => {
  const h = harness({ replies: ['I think you should refactor it.'] });
  const result = await runAgent('task', h.deps);
  assert.equal(result.status, 'no-plan');
  assert.deepEqual(h.applied, []);
  assert.equal(result.lastReply, 'I think you should refactor it.');
});

// ---- deploy ----
test('deploy steps come only from documented deploy sections and package.json scripts', () => {
  const md = ['# Project', '```sh', 'npm run build', '```', '## Deployment', 'Run:', '```bash', '$ npm run build', '# comment', 'docker build \\', '  -t app .', 'kubectl apply -f k8s/', '```', '```json', '{"a":1}', '```', '### Rollback', '```sh', 'kubectl rollout undo deploy/app', '```', '## Other', '```sh', 'rm -rf /', '```'].join('\n');
  const steps = extractDeploySteps('README.md', md).map((s) => s.command);
  assert.deepEqual(steps, ['npm run build', 'docker build -t app .', 'kubectl apply -f k8s/', 'kubectl rollout undo deploy/app']);
  assert.deepEqual(extractDeploySteps('README.md', '# Nothing here\n```sh\nnpm test\n```'), []);
  assert.deepEqual(deployStepsFromPackageJson('{"scripts":{"build":"tsc","deploy":"sh deploy.sh","release:patch":"npm version patch","test":"x"}}').map((s) => s.command), ['npm run deploy', 'npm run release:patch']);
  assert.deepEqual(deployStepsFromPackageJson('not json'), []);
  assert.deepEqual(deployDocCandidates(['README.md', 'src/a.ts', 'docs/DEPLOYMENT.md', 'deploy/README.md', 'docs/arch.md']), ['README.md', 'docs/DEPLOYMENT.md', 'deploy/README.md']);
});

// ---- org sources ----
test('org sources: found, missing and redacted; unknown roots are not read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-ide-org-'));
  const put = (path: string, content: string) => { const full = join(root, path); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, content); };
  try {
    put('organization/governance/registry/organization.json', '{"name":"Test Org","contact":"someone@example.com"}');
    put('organization/docs/engineering/ENGINEERING_STANDARDS.md', `# Standards\nkey ${FAKE_KEY}`);
    put('organization/.env', 'SECRET=nope');
    put('Configuration/policy/audit-policy.json', '{"audit":true}');
    const roots = await findOrgRoots([root]);
    assert.equal(roots.organization.length, 1);
    assert.equal(roots.configuration.length, 1);
    const standards = await readOrgSources('org-standards', roots);
    assert.deepEqual(standards.found.map((f) => f.id), ['org-registry', 'engineering-standards']);
    assert.deepEqual(standards.missing.map((m) => m.id), ['policy-index']);
    const text = formatOrgContext(standards.found, standards.missing);
    assert.ok(!text.includes(FAKE_KEY) && !text.includes('someone@example.com'));
    assert.match(text, /Sources not available[\s\S]*POLICY_INDEX\.md/);
    const security = await readOrgSources('security-policy', roots);
    assert.deepEqual(security.found.map((f) => f.id), ['audit-policy']);
    // A project folder next to organization/ and Configuration/ finds both as siblings.
    const sibling = await findOrgRoots([join(root, 'my-project')]);
    assert.deepEqual([sibling.organization.length, sibling.configuration.length], [1, 1]);
    // A project folder next to organization/ and Configuration/ finds them as siblings.
    mkdirSync(join(root, 'some-project'), { recursive: true });
    const siblings = await findOrgRoots([join(root, 'some-project')]);
    assert.equal(siblings.organization.length, 1);
    assert.equal(siblings.configuration.length, 1);
    // Nothing at all: everything is reported missing.
    const none = await findOrgRoots([join(root, 'organization', 'docs', 'nowhere')]);
    const empty = await readOrgSources('architecture', none);
    assert.equal(empty.found.length, 0);
    assert.equal(empty.missing.length, TOPIC_SOURCES.architecture.length);
    // The allowlist has no secret-bearing names.
    assert.ok(ORG_FILES.every((f) => !/\.env|token|key/i.test(f.file)));
    // Explicit settings folders are honoured.
    const explicit = await findOrgRoots([], { organization: join(root, 'organization'), configuration: join(root, 'Configuration') });
    assert.equal(explicit.organization.length + explicit.configuration.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- SSE ----
test('SSE parser handles split chunks, CRLF and bad JSON', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed('event: meta\ndata: {"model":"m"}\n'), []);
  assert.deepEqual(parser.feed('\nevent: delta\r\ndata: {"text":"hi"}\r\n\r\nevent: x\ndata: {bad\n\n'), [
    { event: 'meta', data: { model: 'm' } }, { event: 'delta', data: { text: 'hi' } },
  ]);
});
