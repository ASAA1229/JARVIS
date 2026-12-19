import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComputerUseEngine } from '../src/computerUse/engine.js';
import { assessChange, diffFingerprints, findText, resolveTarget, validateExpectation, validateSelector } from '../src/computerUse/analysis.js';
import { MonitorInfo, PointerAction, PointerResult, ScreenDriver, ScreenElement, ScreenObservation } from '../src/computerUse/types.js';
import { WindowsScreenDriver, buildObserveScript, buildPointerScript, parseObservation, parsePointerOutput } from '../src/adapters/windowsScreen.js';
import { WindowsAgentError } from '../src/adapters/windowsWindows.js';
import { VerificationOutcome, RiskTier } from '../src/core/types.js';
import { TOOL_REGISTRY, validateToolParameters } from '../src/policy/toolRegistry.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';

const blank = Buffer.alloc(1024, 200).toString('base64');
const changedFp = (() => { const b = Buffer.alloc(1024, 200); for (let i = 0; i < 64; i++) b[i] = 20; return b.toString('base64'); })();

function el(name: string, controlType = 'Button', extra: Partial<ScreenElement> = {}): ScreenElement {
  return { ref: 'e', name, controlType, automationId: '', enabled: true, focused: false, password: false, bounds: { x: 100, y: 100, width: 80, height: 30 }, ...extra };
}

function obs(overrides: Partial<ScreenObservation> = {}): ScreenObservation {
  return {
    capturedAt: 0,
    window: { process: 'notepad', pid: 42, title: 'Untitled - Notepad', bounds: { x: 0, y: 0, width: 800, height: 600 } },
    monitorIndex: 0,
    cursor: { x: 10, y: 10 },
    elements: [el('Save', 'Button', { bounds: { x: 200, y: 50, width: 60, height: 20 } })],
    elementsTruncated: false,
    fingerprint: blank,
    ...overrides,
  };
}

class FakeDriver implements ScreenDriver {
  public observeCalls: Array<{ expectProcess?: string; includeText?: boolean }> = [];
  public pointerCalls: Array<{ action: PointerAction; expectProcess?: string }> = [];
  constructor(private observations: ScreenObservation[], private pointerResults: Array<PointerResult | Error> = []) {}
  isSupportedHost() { return true; }
  async listMonitors(): Promise<MonitorInfo[]> { return [{ index: 0, name: 'DISPLAY1', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]; }
  async observe(options: { expectProcess?: string; includeText?: boolean }) {
    this.observeCalls.push(options);
    const next = this.observations.shift();
    if (!next) throw new Error('no more observations scripted');
    return next;
  }
  async pointer(action: PointerAction, options: { expectProcess?: string }) {
    this.pointerCalls.push({ action, expectProcess: options.expectProcess });
    // Default: a semantic invoke, which leaves the cursor where the observations say it is.
    const next = this.pointerResults.shift() ?? { mechanism: 'invoke' as const, cursor: { x: 10, y: 10 } };
    if (next instanceof Error) throw next;
    return next;
  }
}

const engine = (driver: ScreenDriver) => new ComputerUseEngine(driver, { settleMs: 0, retryDelayMs: 0 });

test('selectors need a target and refuse payment controls; expectations reject unknown keys', () => {
  assert.throws(() => validateSelector({}), /Name the target/);
  assert.throws(() => validateSelector({ name: 'Payment details' }), /financial\/payment/);
  assert.throws(() => validateSelector({ name: 'Save', index: 0 }), /index/);
  assert.deepEqual(validateSelector({ name: ' Save ', controlType: 'Button' }), { name: 'Save', controlType: 'Button' });
  assert.throws(() => validateExpectation({ urlIs: 'x' }), /Unsupported expectation/);
  assert.throws(() => validateExpectation({}), /at least one/);
  assert.deepEqual(validateExpectation({ titleContains: 'Saved' }), { titleContains: 'Saved' });
});

test('target resolution prefers clickable controls, never guesses between equals, and honours index in reading order', () => {
  const o = obs({ elements: [el('Save', 'Text', { bounds: { x: 5, y: 5, width: 40, height: 10 } }), el('Save', 'Button')] });
  const single = resolveTarget(o, { name: 'save' });
  assert.ok(single.ok && single.target.element?.controlType === 'Button' && single.target.source === 'uia');

  const two = obs({ elements: [el('Open', 'Button', { bounds: { x: 300, y: 100, width: 50, height: 20 } }), el('Open', 'Button', { bounds: { x: 10, y: 100, width: 50, height: 20 } })] });
  const ambiguous = resolveTarget(two, { name: 'Open' });
  assert.ok(!ambiguous.ok && ambiguous.reason === 'ambiguous' && ambiguous.candidates.length === 2);
  const first = resolveTarget(two, { name: 'Open', index: 1 });
  assert.ok(first.ok && first.target.point.x === 35, 'index 1 is the left-most control on the same row');

  const disabled = resolveTarget(obs({ elements: [el('Submit', 'Button', { enabled: false })] }), { name: 'Submit' });
  assert.ok(!disabled.ok && disabled.reason === 'disabled');
  const offscreen = resolveTarget(obs({ elements: [el('View', 'MenuItem', { bounds: { x: -31833, y: -31938, width: 75, height: 48 } })] }), { name: 'View' });
  assert.ok(!offscreen.ok, 'controls outside the visible window (for example of a minimized window) are never targets');
  const short = resolveTarget(obs({ elements: [el('Look', 'Button')] }), { name: 'OK' });
  assert.ok(!short.ok, 'a two-letter name never substring-matches');
  assert.ok(resolveTarget(obs({ elements: [el('Bankruptcy filings', 'Button')] }), { name: 'Bankruptcy filings' }).ok, 'payment terms match whole words only');
  const pay = resolveTarget(obs({ elements: [el('Open bank portal', 'Button')] }), { automationId: '', name: 'portal' });
  assert.ok(!pay.ok && pay.reason === 'blocked');
});

test('without an accessible match the resolver asks for local OCR, then clicks the recognised words', () => {
  const noUia = obs({ elements: [] });
  const first = resolveTarget(noUia, { name: 'Run tests' });
  assert.ok(!first.ok && first.needsText === true);
  const withText = obs({ elements: [], text: [{ text: 'Look, Run tests now', bounds: { x: 0, y: 0, width: 0, height: 0 }, words: [
    { text: 'Look,', bounds: { x: 10, y: 300, width: 40, height: 16 } },
    { text: 'Run', bounds: { x: 60, y: 300, width: 30, height: 16 } },
    { text: 'tests', bounds: { x: 95, y: 300, width: 45, height: 16 } },
    { text: 'now', bounds: { x: 145, y: 300, width: 30, height: 16 } },
  ] }] });
  const second = resolveTarget(withText, { name: 'Run tests' });
  assert.ok(second.ok && second.target.source === 'ocr');
  assert.deepEqual(second.target.bounds, { x: 60, y: 300, width: 80, height: 16 });
  assert.equal(findText(withText.text!, 'OK').length, 0, '"OK" must not match inside "Look,"');
  assert.equal(findText(withText.text!, 'look').length, 1, 'punctuation is ignored');
});

test('fingerprint diff ignores caret-sized noise and locates the changed region', () => {
  const window = { x: 0, y: 0, width: 320, height: 320 };
  const noise = Buffer.alloc(1024, 200); noise[500] = 205;
  assert.equal(diffFingerprints(blank, noise.toString('base64'), window).changedCells, 0);
  const diff = diffFingerprints(blank, changedFp, window);
  assert.equal(diff.changedCells, 64);
  assert.deepEqual(diff.region, { x: 0, y: 0, width: 320, height: 20 });
  const change = assessChange(obs(), obs({ window: { ...obs().window, title: 'Saved - Notepad' } }));
  assert.deepEqual(change.signals, ['title']);
});

test('click_element verifies the stated expectation and prefers semantic invoke', async () => {
  const driver = new FakeDriver([obs(), obs({ window: { ...obs().window, title: 'Saved - Notepad' }, fingerprint: changedFp })], [{ mechanism: 'invoke', cursor: { x: 10, y: 10 } }]);
  const result = await engine(driver).execute('desktop:click_element', { name: 'Save', expect: { titleContains: 'Saved' } });
  assert.equal(result.outcome, VerificationOutcome.VERIFIED_SUCCESS);
  assert.equal(result.success, true);
  const action = driver.pointerCalls[0].action as Extract<PointerAction, { kind: 'click' }>;
  assert.equal(action.expectName, 'Save');
  assert.equal(action.preferInvoke, true);
  assert.equal(driver.pointerCalls[0].expectProcess, 'notepad', 'the first observed process is pinned for the action');
});

test('an unchanged screen with an unmet expectation is retried once; a changed but wrong screen is never retried', async () => {
  const noChange = new FakeDriver([obs(), obs(), obs(), obs()]);
  const r1 = await engine(noChange).execute('desktop:click_element', { name: 'Save', expect: { titleContains: 'Saved' } });
  assert.equal(noChange.pointerCalls.length, 2);
  assert.equal(r1.success, false);
  assert.equal(r1.outcome, VerificationOutcome.VERIFIED_FAILURE);

  const wrong = new FakeDriver([obs(), obs({ fingerprint: changedFp })]);
  const r2 = await engine(wrong).execute('desktop:click_element', { name: 'Save', expect: { titleContains: 'Saved' } });
  assert.equal(wrong.pointerCalls.length, 1);
  assert.equal(r2.outcome, VerificationOutcome.PARTIAL_SUCCESS);
  assert.equal(r2.success, false);
  assert.match(r2.error || '', /Not retried/);

  const noExpectation = new FakeDriver([obs(), obs()]);
  const r3 = await engine(noExpectation).execute('desktop:mouse_click', { x: 50, y: 50 });
  assert.equal(noExpectation.pointerCalls.length, 1, 'without an expectation nothing is retried');
  assert.equal(r3.outcome, VerificationOutcome.PARTIAL_SUCCESS);
});

test('manual takeover: moving the mouse or switching windows between attempts hands control back', async () => {
  const moved = new FakeDriver([obs(), obs(), obs({ cursor: { x: 700, y: 500 } })], [{ mechanism: 'mouse', cursor: { x: 230, y: 60 } }]);
  const r1 = await engine(moved).execute('desktop:click_element', { name: 'Save', expect: { titleContains: 'Saved' } });
  assert.equal(r1.interrupted, true);
  assert.equal((r1.data as { manualTakeover?: boolean }).manualTakeover, true);
  assert.equal(moved.pointerCalls.length, 1);

  const switched = new FakeDriver([obs(), obs(), obs({ window: { ...obs().window, pid: 7, process: 'chrome' } })]);
  const r2 = await engine(switched).execute('desktop:click_element', { name: 'Save', expect: { titleContains: 'Saved' } });
  assert.equal(r2.interrupted, true);
  assert.match(r2.error || '', /foreground window changed/);
});

test('timeouts during input are uncertain; pre-input guard refusals are safely retried', async () => {
  const timeout = new FakeDriver([obs()], [new WindowsAgentError('timeout', 'The Windows operation timed out; its side effects are unknown.')]);
  const r1 = await engine(timeout).execute('desktop:mouse_click', { x: 50, y: 50 });
  assert.equal(r1.outcome, VerificationOutcome.UNCERTAIN);

  const guarded = new FakeDriver([obs(), obs(), obs({ fingerprint: changedFp })], [new WindowsAgentError('target_mismatch', 'covered'), { mechanism: 'mouse', cursor: { x: 230, y: 60 } }]);
  const r2 = await engine(guarded).execute('desktop:click_element', { name: 'Save' });
  assert.equal(guarded.pointerCalls.length, 2);
  assert.equal(r2.success, true);
  assert.equal((r2.data as { changeObserved: boolean }).changeObserved, true);

  const outside = new FakeDriver([obs()]);
  const r3 = await engine(outside).execute('desktop:mouse_click', { x: 5000, y: 50 });
  assert.equal(r3.success, false);
  assert.equal(outside.pointerCalls.length, 0);
});

test('OCR is used only when no accessible control matches, and scroll defaults to the window centre', async () => {
  const ocrHit = obs({ elements: [], text: [{ text: 'Deploy', bounds: { x: 0, y: 0, width: 0, height: 0 }, words: [{ text: 'Deploy', bounds: { x: 400, y: 200, width: 60, height: 20 } }] }] });
  const driver = new FakeDriver([obs({ elements: [] }), ocrHit, obs({ fingerprint: changedFp })]);
  const result = await engine(driver).execute('desktop:click_element', { name: 'Deploy' });
  assert.deepEqual(driver.observeCalls.map((c) => c.includeText), [false, true, false]);
  assert.equal((driver.pointerCalls[0].action as Extract<PointerAction, { kind: 'click' }>).preferInvoke, false);
  assert.equal(result.success, true);

  const scroll = new FakeDriver([obs(), obs({ fingerprint: changedFp })]);
  await engine(scroll).execute('desktop:scroll', { direction: 'down', amount: 5 });
  assert.deepEqual(scroll.pointerCalls[0].action, { kind: 'scroll', x: 400, y: 300, direction: 'down', amount: 5 });
  const bad = await engine(scroll).execute('desktop:scroll', { direction: 'sideways' });
  assert.equal(bad.success, false);
});

test('observation results carry no pixel data and screen text is returned only by read_text', async () => {
  const text = [{ text: 'secret line', bounds: { x: 1, y: 1, width: 1, height: 1 }, words: [] }];
  const observed = await engine(new FakeDriver([obs({ text })])).execute('screen:observe', {});
  assert.equal(JSON.stringify(observed.data).includes('fingerprint'), false);
  assert.equal(JSON.stringify(observed.data).includes('secret line'), false);
  const read = await engine(new FakeDriver([obs({ text })])).execute('screen:read_text', {});
  assert.equal(JSON.stringify(read.data).includes('secret line'), true);
  const monitors = await engine(new FakeDriver([])).execute('screen:list_monitors', {});
  assert.equal((monitors.data as { monitors: unknown[] }).monitors.length, 1);
});

test('registry gates: structure is read-only, screen text and pointer input need approval', () => {
  assert.equal(TOOL_REGISTRY.get('screen:observe')?.requiresApproval, false);
  assert.equal(TOOL_REGISTRY.get('screen:list_monitors')?.riskTier, RiskTier.LOW);
  assert.equal(TOOL_REGISTRY.get('screen:read_text')?.requiresApproval, true);
  for (const op of ['desktop:mouse_click', 'desktop:click_element']) {
    assert.equal(TOOL_REGISTRY.get(op)?.riskTier, RiskTier.HIGH);
    assert.equal(TOOL_REGISTRY.get(op)?.requiresApproval, true);
  }
  assert.equal(validateToolParameters('desktop:click_element', { name: 'Save', expect: { titleContains: 'x' } }), undefined);
  assert.match(validateToolParameters('desktop:click_element', { script: 'x' }) || '', /Disallowed/);
  const planner = new LocalHeuristicPlanner();
  const verdict = planner.validatePlanSchema({ intent: 'click', confidence: 0.8, explanation: 'x', operations: [{ operation: 'desktop:click_element', parameters: { name: 'Save' }, justification: 'asked' }] });
  assert.equal(verdict.valid, true, JSON.stringify(verdict.errors));
});

test('pointer scripts check bounds, covering windows, payment controls and the expected control before any input', () => {
  const script = buildPointerScript({ kind: 'click', x: 10, y: 20, button: 'left', clicks: 1, expectName: "O'Brien", preferInvoke: true }, 'notepad');
  const firstInput = Math.min(script.indexOf('SetCursorPos(10'), script.indexOf('.Invoke()'));
  for (const guard of ['POINT_OUTSIDE_TARGET', 'POINT_COVERED', 'financial/payment', 'ELEMENT_MOVED', "-ne 'notepad'", 'DESKTOP_LOCKED']) {
    const at = script.indexOf(guard);
    assert.ok(at > -1 && at < firstInput, guard + ' must precede input');
  }
  assert.ok(script.includes("'o''brien'"), 'control names are PowerShell-escaped');
  const right = buildPointerScript({ kind: 'click', x: 1, y: 1, button: 'right', clicks: 2 }, undefined);
  assert.ok(!right.includes('InvokePattern'), 'right/double clicks always use the mouse');
  assert.ok(right.includes('0x0008'));
  assert.ok(script.indexOf('WINDOW_MINIMIZED') > -1 && script.indexOf('WINDOW_MINIMIZED') < firstInput, 'minimized windows are refused before input');
  assert.ok(buildObserveScript(undefined, false).includes('WINDOW_MINIMIZED'));
  assert.equal(buildObserveScript(undefined, false).includes('OcrEngine'), false);
  assert.equal(buildObserveScript(undefined, true).includes('OcrEngine'), true);
  assert.doesNotMatch(buildObserveScript(undefined, true), /\.Save\(\s*['"$][^m]/, 'the capture is never saved to a file');
  assert.deepEqual(parsePointerOutput('noise\nACT invoke -5,12'), { mechanism: 'invoke', cursor: { x: -5, y: 12 } });
});

test('observation parsing tolerates PowerShell collapsing one-item arrays', () => {
  const parsed = parseObservation(JSON.stringify({ process: 'Code', pid: 9, title: 'x', bounds: [0, 0, 10, 10], cursor: [1, 2], monitor: 0, elements: { n: 'Run', t: 'Button', a: 'run', e: true, f: false, p: false, b: [1, 2, 3, 4] }, truncated: false, fingerprint: blank, text: { t: 'Hello', w: { t: 'Hello', b: [5, 6, 7, 8] } } }));
  assert.equal(parsed.elements.length, 1);
  assert.deepEqual(parsed.elements[0].bounds, { x: 1, y: 2, width: 3, height: 4 });
  assert.equal(parsed.text?.[0].words.length, 1);
  assert.deepEqual(parsed.text?.[0].bounds, { x: 5, y: 6, width: 7, height: 8 });
});

test('the Windows driver validates the process name before running anything', async () => {
  let ran = 0;
  const driver = new WindowsScreenDriver(async () => { ran++; return ''; });
  await assert.rejects(driver.observe({ expectProcess: "x'; Remove-Item" }), /plain process name/);
  await assert.rejects(driver.pointer({ kind: 'scroll', x: 1, y: 1, direction: 'down', amount: 99 }, {}), /1-15/);
  assert.equal(ran, 0);
});
