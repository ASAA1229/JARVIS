import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidateHomes, findVsCode, parseCodeCmd } from '../src/integrations/vscode/vscodeCli.js';
import { VsCodeAdapter, parseTitles, titleShows } from '../src/integrations/vscode/vscodeAdapter.js';
import { integrationById } from '../src/integrations/catalog.js';
import { RepoConnection } from '../src/developer/repoRegistry.js';
import { RiskTier, VerificationOutcome } from '../src/core/types.js';
import { TOOL_REGISTRY } from '../src/policy/toolRegistry.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';

const CODE_CMD = '@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Code.exe" "%~dp0..\\b0a88f1ae0\\resources\\app\\out\\cli.js" %*\r\nendlocal\r\n';

test('code.cmd parsing finds cli.js inside the install folder and refuses anything else', () => {
  assert.equal(parseCodeCmd(CODE_CMD), 'b0a88f1ae0\\resources\\app\\out\\cli.js');
  assert.equal(parseCodeCmd(CODE_CMD.replace('b0a88f1ae0', '..\\..\\evil')), undefined);
  assert.equal(parseCodeCmd('echo nothing'), undefined);
});

test('discovery prefers JARVIS_VSCODE_HOME, then the per-user install, and needs Code.exe, code.cmd and cli.js', () => {
  const env = { JARVIS_VSCODE_HOME: 'D:\\Tools\\VSCode', LOCALAPPDATA: 'C:\\Users\\o\\AppData\\Local', PATH: 'C:\\x;C:\\Users\\o\\AppData\\Local\\Programs\\Microsoft VS Code\\bin' };
  const homes = candidateHomes(env);
  assert.equal(homes[0], 'D:\\Tools\\VSCode');
  assert.ok(homes.includes(join('C:\\Users\\o\\AppData\\Local', 'Programs', 'Microsoft VS Code')));
  const files = new Set([join('C:\\Users\\o\\AppData\\Local\\Programs\\Microsoft VS Code', 'Code.exe'), join('C:\\Users\\o\\AppData\\Local\\Programs\\Microsoft VS Code', 'bin', 'code.cmd'), join('C:\\Users\\o\\AppData\\Local\\Programs\\Microsoft VS Code', 'b0a88f1ae0\\resources\\app\\out\\cli.js')]);
  const found = findVsCode(env, (p) => files.has(p), () => CODE_CMD);
  assert.equal(found?.home, join('C:\\Users\\o\\AppData\\Local', 'Programs', 'Microsoft VS Code'), 'a configured home without Code.exe is skipped');
  assert.equal(findVsCode(env, (p) => files.has(p) && !p.endsWith('cli.js'), () => CODE_CMD), undefined);
});

test('window titles match whole segments only, ignoring the unsaved marker', () => {
  assert.equal(titleShows('● package.json - JARVIS - Visual Studio Code', 'package.json'), true);
  assert.equal(titleShows('package.json.bak - JARVIS - Visual Studio Code', 'package.json'), false);
  assert.equal(titleShows('index.ts - JARVIS - Visual Studio Code', 'jarvis'), true);
  assert.deepEqual(parseTitles('"one"'), ['one']);
  assert.deepEqual(parseTitles(''), []);
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-vscode-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'app.ts'), 'x');
  writeFileSync(join(root, '.env'), 'SECRET=1');
  const repo: RepoConnection = { name: 'demo', path: root, scopes: ['read'], connectedAt: '' };
  const calls: string[][] = [];
  let titles: string[] = [];
  let runnerError: Error | undefined;
  const adapter = new VsCodeAdapter({
    requireRepo: (name) => { if (name !== 'demo') throw new Error(`No repository named "${name}" is connected.`); return repo; },
    windowTitles: async () => titles,
    install: () => ({ home: 'C:\\VSCode', exe: 'C:\\VSCode\\Code.exe', cli: 'C:\\VSCode\\v\\cli.js' }),
    runner: () => async (args) => {
      calls.push(args);
      if (runnerError) throw runnerError;
      if (args[0] === '--version') return '1.151.0\nabc\nx64\n';
      if (args[0] === '--list-extensions') return 'ms-python.python@2026.1.0\nnot an extension line\ngithub.copilot@1.2.3\n';
      return '';
    },
    confirmTimeoutMs: 50,
    pollMs: 10,
  });
  return {
    root, repo, adapter, calls,
    setTitles: (t: string[]) => { titles = t; },
    failRunner: (e: Error) => { runnerError = e; },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('status is reported only after the command line answers', async () => {
  const f = fixture();
  try {
    assert.equal((await f.adapter.status()).state, 'connected');
    const missing = new VsCodeAdapter({ requireRepo: () => f.repo, windowTitles: async () => [], install: () => undefined });
    assert.equal((await missing.status()).state, 'not_configured');
    const broken = new VsCodeAdapter({ requireRepo: () => f.repo, windowTitles: async () => [], install: () => ({ home: 'h', exe: 'e', cli: 'c' }), runner: () => async () => { throw new Error('no'); } });
    assert.equal((await broken.status()).state, 'error');
  } finally { f.cleanup(); }
});

test('open_file passes the repository folder first and an absolute --goto target, then confirms the window', async () => {
  const f = fixture();
  try {
    f.setTitles(['app.ts - demo - Visual Studio Code']);
    const result = await f.adapter.execute('vscode:open_file', { repo: 'demo', path: 'src/app.ts', line: 12, column: 3 });
    assert.equal(result.outcome, VerificationOutcome.VERIFIED_SUCCESS);
    assert.deepEqual(f.calls[0], [f.root, '--goto', join(f.root, 'src', 'app.ts') + ':12:3']);
    assert.equal((result.evidence as { cursorLineVerified?: boolean }).cursorLineVerified, false, 'the cursor line is never claimed as verified');

    f.setTitles(['other.ts - demo - Visual Studio Code']);
    const unconfirmed = await f.adapter.execute('vscode:open_folder', { repo: 'demo' });
    assert.equal(unconfirmed.outcome, VerificationOutcome.PARTIAL_SUCCESS, 'without a matching title the open is not claimed as verified');
  } finally { f.cleanup(); }
});

test('secret files, paths outside the repo, flag-like names and bad positions never reach VS Code', async () => {
  const f = fixture();
  try {
    for (const [params, pattern] of [
      [{ repo: 'demo', path: '.env' }, /protected|secret/i],
      [{ repo: 'demo', path: '../outside.txt' }, /outside/],
      [{ repo: 'demo', path: 'src/app.ts', column: 4 }, /column needs a line/],
      [{ repo: 'demo', path: 'src/app.ts', line: 0 }, /line must be/],
      [{ repo: 'demo', path: '.' }, /Name a file/],
      [{ repo: 'other', path: 'src/app.ts' }, /No repository named/],
      [{ path: 'src/app.ts' }, /Name the connected repository/],
    ] as const) {
      const result = await f.adapter.execute('vscode:open_file', params as Record<string, unknown>);
      assert.equal(result.success, false, JSON.stringify(params));
      assert.match(result.error ?? '', pattern);
    }
    assert.equal(f.calls.length, 0, 'nothing invalid was passed to the command line');
    f.setTitles(['--install-extension - demo - Visual Studio Code']);
    await f.adapter.execute('vscode:open_file', { repo: 'demo', path: '--install-extension' });
    const passed = f.calls.at(-1) ?? [];
    assert.ok(passed.filter((arg) => arg.startsWith('-')).every((arg) => arg === '--goto'), 'owner text never becomes a CLI flag');
  } finally { f.cleanup(); }
});

test('a failing command line is uncertain, cancellation is reported, and extensions are parsed strictly', async () => {
  const f = fixture();
  try {
    const list = await f.adapter.execute('vscode:list_extensions', {});
    assert.deepEqual((list.data as { extensions: unknown[] }).extensions, [{ id: 'ms-python.python', version: '2026.1.0' }, { id: 'github.copilot', version: '1.2.3' }]);
    f.failRunner(new Error('exit 1'));
    assert.equal((await f.adapter.execute('vscode:open_folder', { repo: 'demo' })).outcome, VerificationOutcome.UNCERTAIN);
    const controller = new AbortController(); controller.abort();
    const cancelled = await f.adapter.execute('vscode:open_folder', { repo: 'demo' }, controller.signal);
    assert.equal(cancelled.interrupted, true);
  } finally { f.cleanup(); }
});

test('VS Code tools: read-only ones need no approval, opening needs approval; catalog and planner agree', async () => {
  assert.equal(TOOL_REGISTRY.get('vscode:status')?.requiresApproval, false);
  assert.equal(TOOL_REGISTRY.get('vscode:list_extensions')?.requiresApproval, false);
  for (const op of ['vscode:open_folder', 'vscode:open_file']) {
    assert.equal(TOOL_REGISTRY.get(op)?.riskTier, RiskTier.MEDIUM);
    assert.equal(TOOL_REGISTRY.get(op)?.requiresApproval, true);
  }
  const entry = integrationById('vscode');
  assert.equal(entry?.category, 'developer-tools');
  assert.deepEqual(entry?.operations.map((o) => o.operation), ['vscode:status', 'vscode:list_extensions', 'vscode:open_folder', 'vscode:open_file']);
  const planner = new LocalHeuristicPlanner();
  const file = await planner.generatePlan('open src/core/service.ts in the jarvis repo at line 120 in VS Code', {} as never);
  assert.equal(file.operations[0]?.operation, 'vscode:open_file');
  assert.deepEqual(file.operations[0]?.parameters, { repo: 'jarvis', path: 'src/core/service.ts', line: 120 });
  const folder = await planner.generatePlan('open the jarvis project in vscode', {} as never);
  assert.deepEqual(folder.operations[0], { operation: 'vscode:open_folder', parameters: { repo: 'jarvis' }, justification: 'Owner asked to open the repository in VS Code' });
  const extensions = await planner.generatePlan('list my VS Code extensions', {} as never);
  assert.equal(extensions.operations[0]?.operation, 'vscode:list_extensions');
});
