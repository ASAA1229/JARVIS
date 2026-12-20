/**
 * Manual takeover and handback of a running multi-step task (JAR-CU-06/07).
 * Uses a fake screen driver only: no real window, pointer or overlay is touched.
 */
process.env.JARVIS_OVERLAY = 'off';

import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JarvisCoreService, PAUSE_TTL_MS } from '../src/core/service.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission, TaskState } from '../src/core/types.js';
import { lifecycleFromTaskState } from '../src/core/commandLifecycle.js';
import { ComputerUseEngine } from '../src/computerUse/engine.js';
import type { MonitorInfo, PointerAction, PointerResult, ScreenDriver, ScreenElement, ScreenObservation } from '../src/computerUse/types.js';

const TOKEN = 'owner-control-token-for-takeover-tests-0123456789';
let directory: string;
const services: JarvisCoreService[] = [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'jarvis-takeover-')); });
afterEach(() => { for (const s of services.splice(0)) s.stopBackgroundServices(); rmSync(directory, { recursive: true, force: true }); });

const fingerprint = Buffer.alloc(1024, 200).toString('base64');
function obs(overrides: Partial<ScreenObservation> = {}, elements: ScreenElement[] = []): ScreenObservation {
  return {
    capturedAt: 0,
    window: { process: 'notepad', pid: 42, title: 'Untitled - Notepad', bounds: { x: 0, y: 0, width: 800, height: 600 } },
    monitorIndex: 0,
    cursor: { x: 10, y: 10 },
    elements,
    elementsTruncated: false,
    fingerprint,
    ...overrides,
  };
}
const saveButton: ScreenElement = { ref: 'e1', name: 'Save', controlType: 'Button', automationId: '', enabled: true, focused: false, password: false, bounds: { x: 200, y: 50, width: 60, height: 20 } };

/** Scripted driver: observations are consumed in order and the last one repeats. */
class FakeDriver implements ScreenDriver {
  public observeCalls = 0;
  public pointerCalls: PointerAction[] = [];
  public gate?: Promise<void>;
  public onObserve?: () => void;
  constructor(public observations: ScreenObservation[]) {}
  isSupportedHost() { return true; }
  async listMonitors(): Promise<MonitorInfo[]> { return [{ index: 0, name: 'DISPLAY1', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]; }
  async observe(): Promise<ScreenObservation> {
    this.observeCalls++;
    this.onObserve?.();
    if (this.gate) { const gate = this.gate; this.gate = undefined; await gate; }
    return this.observations.length > 1 ? this.observations.shift()! : this.observations[0];
  }
  async pointer(action: PointerAction): Promise<PointerResult> {
    this.pointerCalls.push(action);
    return { mechanism: 'invoke', cursor: { x: 10, y: 10 } };
  }
}

function make(driver: ScreenDriver): JarvisCoreService {
  const s = new JarvisCoreService(new LocalHeuristicPlanner(), join(directory, 'audit.log'), join(directory, 'state'), TOKEN);
  (s as unknown as { computerUse: ComputerUseEngine }).computerUse = new ComputerUseEngine(driver, { settleMs: 0, retryDelayMs: 0 });
  services.push(s);
  return s;
}
function ownerSession(s: JarvisCoreService): string {
  const keys = CryptoUtil.generateEd25519KeyPair();
  const challenge = s.identity.createEnrollmentChallenge([Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE, Permission.APP_LAUNCH]);
  const enrolled = s.identity.enrollDevice(challenge.challengeToken, 'owner', keys.publicKey);
  assert.equal(enrolled.success, true);
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, keys.privateKey);
  return s.identity.createSession(enrolled.deviceId!, signature, timestamp, nonce).sessionId!;
}
const observeSteps = (n: number) => Array.from({ length: n }, () => ({ operation: 'screen:observe', parameters: {} }));

/** Start a task whose first observation blocks, and request a takeover while it runs. */
async function pauseDuringFirstStep(s: JarvisCoreService, driver: FakeDriver, session: string, steps = observeSteps(3)) {
  let release!: () => void;
  driver.gate = new Promise<void>((resolve) => { release = resolve; });
  const running = new Promise<void>((resolve) => { driver.onObserve = resolve; });
  const pending = s.submitOperations(session, 'Look at the screen three times', steps);
  await running;
  driver.onObserve = undefined;
  const taskId = s.listTasks().find((task) => task.state === TaskState.EXECUTING)!.id;
  const pause = s.pauseTask(taskId, session);
  assert.equal(pause.success, true, pause.message);
  release();
  return { taskId, result: await pending };
}

test('takeover lets the running step finish, then pauses before the next step', async () => {
  const driver = new FakeDriver([obs()]);
  const s = make(driver);
  const session = ownerSession(s);
  const { taskId, result } = await pauseDuringFirstStep(s, driver, session);
  assert.equal(result.state, TaskState.PAUSED);
  assert.deepEqual(result.data, { paused: true, reason: 'owner_takeover', resumeIndex: 1, totalSteps: 3 });
  assert.equal(driver.observeCalls, 1, 'no further step ran after the takeover');
  const task = s.getTask(taskId)!;
  assert.deepEqual(task.steps!.map((step) => step.status), ['completed', 'paused']);
  assert.equal(lifecycleFromTaskState(TaskState.PAUSED), 'queued');
  assert.equal(s.pauseTask(taskId, session).message, 'Already paused; you have control.');

  const resumed = await s.resumeTask(taskId, session);
  assert.equal(resumed.success, true);
  assert.equal(resumed.state, TaskState.COMPLETED);
  assert.equal(driver.observeCalls, 3, 'the handback ran exactly the two remaining steps');
  assert.equal(s.getTask(taskId)!.pause, undefined);
  const events = s.audit.getPublicRecords().map((record) => record.eventType);
  assert.ok(events.includes('TASK_PAUSED') && events.includes('TASK_RESUMED'), 'pause and handback are audited');
});

test('handback can redirect the remaining steps with explicit operations, which still face policy', async () => {
  const driver = new FakeDriver([obs()]);
  const s = make(driver);
  const session = ownerSession(s);
  const { taskId } = await pauseDuringFirstStep(s, driver, session);

  await assert.rejects(s.resumeTask(taskId, session, { operations: [{ operation: 'workflow:run', parameters: { name: 'x' } }] }), /not a registered operation/);
  await assert.rejects(s.resumeTask(taskId, session, { operations: [{ operation: 'no:such_tool' }] }), /not a registered operation/);
  await assert.rejects(s.resumeTask(taskId, session, { operations: [] }), /1-20 steps/);
  await assert.rejects(s.resumeTask(taskId, session, { operations: [{ operation: 'screen:observe' }], text: 'list my memories' }), /either operations or text/);
  assert.equal(s.getTask(taskId)!.state, TaskState.PAUSED, 'a rejected redirect leaves the task paused');

  // A redirected high-risk step is not pre-approved by the handback.
  const redirected = await s.resumeTask(taskId, session, { operations: [{ operation: 'desktop:click_element', parameters: { name: 'Save' } }] });
  assert.equal(redirected.state, TaskState.AWAITING_APPROVAL);
  assert.ok(redirected.approvalId);
  assert.deepEqual(s.getTask(taskId)!.operations!.map((op) => op.operation), ['screen:observe', 'desktop:click_element']);
  assert.equal(driver.pointerCalls.length, 0);
});

test('handback can redirect with a new instruction, planned like a fresh request', async () => {
  const driver = new FakeDriver([obs()]);
  const s = make(driver);
  const session = ownerSession(s);
  const { taskId } = await pauseDuringFirstStep(s, driver, session);
  const resumed = await s.resumeTask(taskId, session, { text: 'list my memories' });
  assert.equal(resumed.success, true);
  assert.deepEqual(s.getTask(taskId)!.operations!.map((op) => op.operation), ['screen:observe', 'memory:list']);
  assert.equal(driver.observeCalls, 1, 'the replaced observation steps never ran');
});

test('a paused task can be cancelled, and is cancelled when not handed back in time', async () => {
  const driver = new FakeDriver([obs()]);
  const s = make(driver);
  const session = ownerSession(s);
  const first = await pauseDuringFirstStep(s, driver, session);
  const cancelled = s.cancelTask(first.taskId, session);
  assert.equal(cancelled.success, true);
  assert.equal(s.getTask(first.taskId)!.state, TaskState.CANCELLED);
  assert.equal((await s.resumeTask(first.taskId, session)).success, false);

  const second = await pauseDuringFirstStep(s, driver, session);
  assert.equal(s.reconcileStaleTasks(Date.now() + PAUSE_TTL_MS + 1000) >= 1, true);
  const expired = s.getTask(second.taskId)!;
  assert.equal(expired.state, TaskState.CANCELLED);
  assert.match(expired.error!, /Not handed back/);
});

test('a task waiting for approval pauses at once and its approval can no longer run it', async () => {
  const driver = new FakeDriver([obs({}, [saveButton])]);
  const s = make(driver);
  const session = ownerSession(s);
  const pending = await s.submitOperations(session, 'Click save', [{ operation: 'desktop:click_element', parameters: { name: 'Save' } }]);
  assert.equal(pending.state, TaskState.AWAITING_APPROVAL);
  const pause = s.pauseTask(pending.taskId, session);
  assert.equal(pause.success, true);
  assert.equal(pause.state, TaskState.PAUSED);
  await assert.rejects(s.approveTask(pending.approvalId!, session));
  assert.equal(driver.pointerCalls.length, 0);
});

test('when the engine sees the person take over before any input, the task pauses and the handback re-runs that step', async () => {
  // Attempt 1: no Save button yet (and none in the text either). Attempt 2: another window is in front.
  const driver = new FakeDriver([obs(), obs(), obs({ window: { process: 'chrome', pid: 99, title: 'Inbox', bounds: { x: 0, y: 0, width: 800, height: 600 } } })]);
  const s = make(driver);
  const session = ownerSession(s);
  const pending = await s.submitOperations(session, 'Click save', [
    { operation: 'desktop:click_element', parameters: { name: 'Save', retries: 1, expect: { titleContains: 'Saved' } } },
  ]);
  const paused = await s.approveTask(pending.approvalId!, session);
  assert.equal(paused.state, TaskState.PAUSED);
  assert.equal((paused.data as { reason: string }).reason, 'input_detected');
  assert.equal((paused.data as { resumeIndex: number }).resumeIndex, 0, 'the interrupted step is re-run, not skipped');
  assert.equal(driver.pointerCalls.length, 0, 'no input was sent');

  // Handback: the step needs a fresh approval, then runs against a fresh observation.
  driver.observations = [obs({}, [saveButton]), obs({ window: { process: 'notepad', pid: 42, title: 'Saved - Notepad', bounds: { x: 0, y: 0, width: 800, height: 600 } } })];
  const resumed = await s.resumeTask(pending.taskId, session);
  assert.equal(resumed.state, TaskState.AWAITING_APPROVAL);
  const done = await s.approveTask(resumed.approvalId!, session);
  assert.equal(done.state, TaskState.COMPLETED);
  assert.equal(driver.pointerCalls.length, 1);
});

test('takeover is refused for the last running step and for other devices', async () => {
  const driver = new FakeDriver([obs()]);
  const s = make(driver);
  const session = ownerSession(s);
  let release!: () => void;
  driver.gate = new Promise<void>((resolve) => { release = resolve; });
  const running = new Promise<void>((resolve) => { driver.onObserve = resolve; });
  const pending = s.submitOperations(session, 'Look once', observeSteps(1));
  await running;
  const taskId = s.listTasks().find((task) => task.state === TaskState.EXECUTING)!.id;
  const refused = s.pauseTask(taskId, session);
  assert.equal(refused.success, false);
  assert.match(refused.message, /last step/);
  release();
  assert.equal((await pending).state, TaskState.COMPLETED);
  assert.throws(() => s.pauseTask(taskId, 'not-a-session'), /not authenticated/);
});
