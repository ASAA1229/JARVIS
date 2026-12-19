import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { execFileSync, ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import { OverlayScene, describeOperation, intersects, placePanel, resultScene, targetScene, validateShapes } from '../src/overlay/scene.js';
import { OverlayController, describeResult } from '../src/overlay/overlayController.js';
import { OverlayRenderer, WindowsOverlayRenderer, buildOverlayScript } from '../src/adapters/windowsOverlay.js';
import { ComputerUseEngine, LocateResult } from '../src/computerUse/engine.js';
import { MonitorInfo, PointerAction, ScreenDriver, ScreenObservation } from '../src/computerUse/types.js';
import { RiskTier, VerificationOutcome } from '../src/core/types.js';
import { TOOL_REGISTRY } from '../src/policy/toolRegistry.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';

const monitor: MonitorInfo = { index: 0, name: 'DISPLAY1', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };

class RecordingRenderer implements OverlayRenderer {
  scenes: Array<OverlayScene | 'clear'> = [];
  constructor(private readonly available = true, private readonly ack = true) {}
  isAvailable() { return this.available; }
  async show(scene: OverlayScene) { this.scenes.push(scene); return this.ack; }
  clear() { this.scenes.push('clear'); }
  dispose() {}
}

function controller(renderer: OverlayRenderer, locate?: (p: Record<string, unknown>) => Promise<LocateResult>) {
  return new OverlayController(renderer, {
    listMonitors: async () => [monitor],
    locate: locate ?? (async () => ({ ok: false, message: 'none', reason: 'not_found', candidates: [] })),
  }, { previewMs: 0 });
}

test('shapes from the planner are validated, capped and cleaned', () => {
  assert.throws(() => validateShapes([]), /1-24/);
  assert.throws(() => validateShapes(new Array(25).fill({ kind: 'box', x: 0, y: 0, w: 1, h: 1 })), /1-24/);
  assert.throws(() => validateShapes([{ kind: 'image', x: 0, y: 0 }]), /kind must be/);
  assert.throws(() => validateShapes([{ kind: 'box', x: 0.5, y: 0, w: 1, h: 1 }]), /integer/);
  assert.throws(() => validateShapes([{ kind: 'box', x: 0, y: 0, w: 0, h: 1 }]), /positive/);
  assert.throws(() => validateShapes([{ kind: 'box', x: 0, y: 0, w: 1, h: 1, tone: 'purple' }]), /tone/);
  const [label] = validateShapes([{ kind: 'label', x: 1, y: 2, text: 'line one\nline\u0007two' }]);
  assert.deepEqual(label, { kind: 'label', x: 1, y: 2, text: 'line one line two', tone: 'info' });
});

test('the panel never covers the target when a free corner exists', () => {
  const work = monitor.workArea;
  const bottomRightTarget = { x: 1700, y: 900, width: 150, height: 80 };
  const panel = placePanel(work, 200, [bottomRightTarget]);
  assert.equal(intersects(panel, bottomRightTarget), false);
  const scene = targetScene({ bounds: { x: 100, y: 100, width: 80, height: 30 }, label: 'Save', action: 'Clicking "Save"', monitor, progress: { title: 'Save file', steps: ['Open Notepad', 'Click "Save"', 'Verify'], index: 1 } });
  assert.equal(scene.shapes[0].kind, 'box');
  assert.equal(intersects({ x: scene.panel!.x, y: scene.panel!.y, width: scene.panel!.w, height: 200 }, { x: 96, y: 96, width: 88, height: 38 }), false);
  assert.equal(scene.panel?.current, 'Clicking "Save"');
  assert.equal(scene.panel?.next, 'Verify');
  assert.equal(scene.panel?.stepIndex, 1);
  assert.match(scene.panel?.hint ?? '', /stop/);
  const arrow = scene.shapes.find((s) => s.kind === 'arrow') as Extract<OverlayScene['shapes'][number], { kind: 'arrow' }>;
  assert.ok(arrow, 'an arrow leads from the panel to the target');
  assert.ok(!(arrow.x2 >= 96 && arrow.x2 <= 184 && arrow.y2 >= 96 && arrow.y2 <= 134), 'the arrow stops short of the control so it does not hide it');
});

test('result scenes colour the outcome and descriptions never reveal typed text', () => {
  assert.equal(resultScene({ success: true, uncertain: false, message: 'ok', bounds: { x: 1, y: 1, width: 5, height: 5 }, monitor }).shapes[0].tone, 'ok');
  assert.equal(resultScene({ success: false, uncertain: true, message: '?', monitor }).panel?.tone, 'warn');
  assert.equal(resultScene({ success: false, uncertain: false, message: 'x', monitor }).panel?.tone, 'error');
  assert.equal(describeOperation('desktop:type_text', { text: 'my password 123', expectProcess: 'notepad' }), 'Type 15 characters in notepad');
  assert.equal(describeOperation('desktop:click_element', { name: 'Save' }), 'Click "Save"');
  assert.equal(describeResult({ success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS }), 'Done and verified.');
  assert.match(describeResult({ success: false, outcome: VerificationOutcome.UNCERTAIN, error: 'timed out' }), /Unclear/);
});

test('progress is shown only for screen tasks and is reset by other tasks', async () => {
  const renderer = new RecordingRenderer();
  const overlay = controller(renderer);
  overlay.setProgress('Save it', [{ operation: 'app:launch', parameters: { appId: 'notepad' } }, { operation: 'desktop:click_element', parameters: { name: 'Save' } }], 1);
  await overlay.onTarget({ operation: 'desktop:click_element', action: { kind: 'click', x: 10, y: 10, button: 'left', clicks: 1 }, bounds: { x: 0, y: 0, width: 20, height: 20 }, label: 'Save', window: monitor.bounds, monitorIndex: 0, attempt: 1 });
  const first = renderer.scenes[0] as OverlayScene;
  assert.equal(first.panel?.title, 'Save it');
  assert.deepEqual(first.panel?.steps, ['Open notepad', 'Click "Save"']);
  overlay.setProgress('Read a file', [{ operation: 'file:read', parameters: { path: 'a.txt' } }], 0);
  await overlay.onTarget({ operation: 'desktop:mouse_click', action: { kind: 'click', x: 10, y: 10, button: 'right', clicks: 1 }, bounds: { x: 0, y: 0, width: 20, height: 20 }, window: monitor.bounds, monitorIndex: 0, attempt: 1 });
  const second = renderer.scenes[1] as OverlayScene;
  assert.equal(second.panel?.title, 'JARVIS', 'a later non-screen task never shows stale steps');
  assert.match(second.panel?.current ?? '', /^Right-clicking 10, 10/);
});

test('teaching mode points without acting, and never returns OCR screen text', async () => {
  const renderer = new RecordingRenderer();
  const located: LocateResult = { ok: true, target: { source: 'ocr', label: 'Account 1234 balance', point: { x: 50, y: 50 }, bounds: { x: 40, y: 40, width: 20, height: 20 } }, window: { process: 'app', pid: 1, title: 't', bounds: monitor.bounds }, monitorIndex: 0 };
  let asked: Record<string, unknown> | undefined;
  const overlay = controller(renderer, async (p) => { asked = p; return located; });
  const result = await overlay.execute('overlay:show_guide', { text: 'Deploy', note: 'Starts the release', ttlSeconds: 5 });
  assert.equal(result.outcome, VerificationOutcome.VERIFIED_SUCCESS);
  assert.deepEqual(asked, { text: 'Deploy' }, 'only the selector is used to locate');
  assert.equal(JSON.stringify(result.data).includes('1234'), false);
  const scene = renderer.scenes[0] as OverlayScene;
  assert.equal(scene.ttlMs, 5000);
  assert.equal(scene.panel?.next, 'Starts the release');
  assert.equal(JSON.stringify(scene).includes('1234'), false, 'the overlay labels OCR targets with the owner\'s words');

  const missing = await controller(new RecordingRenderer()).execute('overlay:show_guide', { name: 'Nope' });
  assert.equal(missing.success, false);
  assert.equal((await overlay.execute('overlay:show_steps', { steps: ['a', 'b'], current: 5 })).success, false);
  assert.equal((await overlay.execute('overlay:annotate', { shapes: [{ kind: 'box', x: 1, y: 1, w: 2, h: 2 }], ttlSeconds: 500 })).success, false);
  assert.equal((await overlay.execute('overlay:clear', {})).success, true);
  assert.equal(renderer.scenes.at(-1), 'clear');
});

test('an overlay that is off or does not confirm drawing reports failure honestly', async () => {
  const off = await controller(new RecordingRenderer(false)).execute('overlay:show_steps', { steps: ['a'] });
  assert.equal(off.failureKind, 'unsupported');
  const unacknowledged = await controller(new RecordingRenderer(true, false)).execute('overlay:show_steps', { steps: ['a'] });
  assert.equal(unacknowledged.success, false);
  assert.match(unacknowledged.error ?? '', /did not confirm/);
});

const blank = Buffer.alloc(1024, 200).toString('base64');
function obs(): ScreenObservation {
  return { capturedAt: 0, window: { process: 'notepad', pid: 1, title: 'x', bounds: { x: 0, y: 0, width: 800, height: 600 } }, monitorIndex: 0, cursor: { x: 1, y: 1 }, elements: [{ ref: 'e0', name: 'Save', controlType: 'Button', automationId: '', enabled: true, focused: false, password: false, bounds: { x: 100, y: 100, width: 60, height: 20 } }], elementsTruncated: false, fingerprint: blank };
}

test('the engine shows the target before input and the outcome after; observer failures never affect actions', async () => {
  const order: string[] = [];
  const driver: ScreenDriver = {
    isSupportedHost: () => true,
    listMonitors: async () => [monitor],
    observe: async () => { order.push('observe'); return obs(); },
    pointer: async (_a: PointerAction) => { order.push('pointer'); return { mechanism: 'invoke', cursor: { x: 1, y: 1 } }; },
  };
  const seen: string[] = [];
  const engine = new ComputerUseEngine(driver, { settleMs: 0, retryDelayMs: 0, observer: {
    onTarget: (e) => { order.push('target'); seen.push(`target:${e.label}:${e.bounds.x}`); },
    onResult: (e) => { order.push('result'); seen.push(`result:${e.result.success}:${e.bounds?.x}`); },
  } });
  const result = await engine.execute('desktop:click_element', { name: 'Save' });
  assert.equal(result.success, true);
  assert.deepEqual(order, ['observe', 'target', 'pointer', 'observe', 'result']);
  assert.deepEqual(seen, ['target:Save:100', 'result:true:100']);

  const broken = new ComputerUseEngine(driver, { settleMs: 0, retryDelayMs: 0, observer: { onTarget: () => { throw new Error('draw failed'); }, onResult: () => new Promise(() => undefined) } });
  const started = Date.now();
  const stillWorks = await broken.execute('desktop:click_element', { name: 'Save' });
  assert.equal(stillWorks.success, true);
  assert.ok(Date.now() - started < 3_000, 'a hung observer is bounded');

  const failures: string[] = [];
  const reporting = new ComputerUseEngine(driver, { observer: { onResult: (e) => { failures.push(String(e.result.error)); } } });
  await reporting.execute('desktop:click_element', { name: 'Pay bills via bank' });
  assert.match(failures[0], /financial\/payment/, 'validation failures are reported to the overlay too');
});

class FakeOverlayProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  lines: string[] = [];
  stdin: Writable;
  constructor(reply: (line: string, self: FakeOverlayProcess) => void) {
    super();
    this.stdin = new Writable({ write: (chunk, _e, done) => { for (const l of String(chunk).split('\n').filter(Boolean)) { this.lines.push(l); reply(l, this); } done(); } });
  }
  kill() { this.emit('exit'); return true; }
  unref() {}
}

test('the Windows renderer streams scenes as JSON lines and waits for the overlay to confirm', async () => {
  const processes: FakeOverlayProcess[] = [];
  const renderer = new WindowsOverlayRenderer({ spawnProcess: () => {
    const p = new FakeOverlayProcess((line, self) => { const msg = JSON.parse(line); if (msg.type === 'scene') self.stdout.write(msg.ttlMs === 13 ? 'ERR bad\n' : 'SHOWN\n'); });
    processes.push(p);
    return p as unknown as ChildProcessWithoutNullStreams;
  } });
  assert.equal(await renderer.show({ shapes: [], ttlMs: 1000 }), true);
  assert.equal(await renderer.show({ shapes: [], ttlMs: 13 }), false);
  renderer.clear();
  renderer.dispose();
  assert.equal(processes.length, 1);
  const types = processes[0].lines.map((l) => JSON.parse(l).type);
  assert.deepEqual(types, ['scene', 'scene', 'clear', 'quit']);

  const dying = new WindowsOverlayRenderer({ spawnProcess: () => { const p = new FakeOverlayProcess((_l, self) => setImmediate(() => self.emit('exit'))); return p as unknown as ChildProcessWithoutNullStreams; } });
  assert.equal(await dying.show({ shapes: [], ttlMs: 1 }), false, 'an overlay that exits is reported as not drawn');
});

test('overlay tools are read-only drawing: low risk, no approval, planner phrases map to them', async () => {
  for (const op of ['overlay:show_guide', 'overlay:show_steps', 'overlay:annotate', 'overlay:clear']) {
    assert.equal(TOOL_REGISTRY.get(op)?.riskTier, RiskTier.LOW, op);
    assert.equal(TOOL_REGISTRY.get(op)?.requiresApproval, false, op);
  }
  const planner = new LocalHeuristicPlanner();
  const where = await planner.generatePlan('show me where the Run button is in Code', {} as never);
  assert.equal(where.operations[0]?.operation, 'overlay:show_guide');
  assert.deepEqual(where.operations[0]?.parameters, { name: 'Run', expectProcess: 'Code' });
  const clear = await planner.generatePlan('clear the highlights', {} as never);
  assert.equal(clear.operations[0]?.operation, 'overlay:clear');
});

test('the overlay program compiles with Windows PowerShell (no window is opened)', { skip: process.platform !== 'win32' }, () => {
  const output = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(buildOverlayScript(true), 'utf16le').toString('base64')], { timeout: 60_000 }).toString();
  assert.match(output, /COMPILED/);
});
