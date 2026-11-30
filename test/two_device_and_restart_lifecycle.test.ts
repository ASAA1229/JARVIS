import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JarvisCoreService } from '../src/core/service.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission, TaskState } from '../src/core/types.js';

/**
 * Simulated two-phone authorization/revocation, plus approval cancel/stop and memory
 * persistence across restarts. Devices are simulated key pairs; no physical phone is involved.
 */
const TOKEN = 'owner-control-token-for-two-device-tests-0123456789';
let directory: string;
const services: JarvisCoreService[] = [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'jarvis-two-device-')); });
afterEach(() => { for (const s of services.splice(0)) s.stopBackgroundServices(); rmSync(directory, { recursive: true, force: true }); });

function make(): JarvisCoreService {
  const s = new JarvisCoreService(new LocalHeuristicPlanner(), join(directory, 'audit.log'), join(directory, 'state'), TOKEN);
  services.push(s);
  return s;
}
type Dev = { deviceId: string; keys: { privateKey: string; publicKey: string } };
function enroll(s: JarvisCoreService, name: string, permissions: Permission[]): Dev {
  const keys = CryptoUtil.generateEd25519KeyPair();
  const challenge = s.identity.createEnrollmentChallenge(permissions);
  const enrolled = s.identity.enrollDevice(challenge.challengeToken, name, keys.publicKey, 'Android');
  assert.equal(enrolled.success, true);
  return { deviceId: enrolled.deviceId!, keys };
}
function login(s: JarvisCoreService, d: Dev): { success: boolean; sessionId?: string } {
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  return s.identity.createSession(d.deviceId, CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, d.keys.privateKey), timestamp, nonce);
}
const OWNER = [Permission.SYSTEM_INFO_READ, Permission.DEVICE_MANAGE, Permission.APP_LAUNCH];
const PHONE = [Permission.SYSTEM_INFO_READ, Permission.APP_LAUNCH];
const launch = [{ operation: 'app:launch', parameters: { appId: 'notepad' } }];
const note = (content: string) => [{ operation: 'memory:save', parameters: { category: 'preference', content } }];

test('two phones authorize independently; revoking one leaves the other and the owner working', async () => {
  const s = make();
  const owner = enroll(s, 'owner', OWNER);
  const phoneA = enroll(s, 'phone-a', PHONE);
  const phoneB = enroll(s, 'phone-b', PHONE);
  const ownerSession = login(s, owner).sessionId!;
  const a = login(s, phoneA).sessionId!;
  const b = login(s, phoneB).sessionId!;

  const taskA = await s.submitOperations(a, 'A launch', launch);
  const taskB = await s.submitOperations(b, 'B launch', launch);
  assert.equal(taskA.state, TaskState.AWAITING_APPROVAL);
  assert.equal(taskB.state, TaskState.AWAITING_APPROVAL);

  // Phone B cannot cancel phone A's task.
  assert.throws(() => s.cancelTask(taskA.taskId, b), /requesting device or an owner/);
  assert.equal(s.getTask(taskA.taskId)?.state, TaskState.AWAITING_APPROVAL);

  // Owner revokes phone A (a lost phone): its session dies and it cannot sign a new one.
  assert.equal(s.identity.revokeDevice(phoneA.deviceId, 'lost'), true);
  assert.equal(s.identity.validateDeviceSession(a).valid, false);
  assert.equal(login(s, phoneA).success, false, 'a revoked phone cannot sign a new session');
  assert.equal(s.identity.validateDeviceSession(b).valid, true);
  assert.equal(s.identity.validateDeviceSession(ownerSession).valid, true);
  await assert.rejects(() => s.submitOperations(a, 'late', launch));

  // Phone B's pending approval is untouched and the owner can still decide it.
  assert.equal(s.getTask(taskB.taskId)?.state, TaskState.AWAITING_APPROVAL);
  // Rejected rather than approved so the test never launches a real application.
  const done = await s.rejectTask(taskB.approvalId!, ownerSession);
  assert.equal(done.success, true);
});

test('revocation of one phone is durable across restart; the other phone and owner re-authenticate', () => {
  const first = make();
  const owner = enroll(first, 'owner', OWNER);
  const phoneA = enroll(first, 'phone-a', PHONE);
  const phoneB = enroll(first, 'phone-b', PHONE);
  first.identity.revokeDevice(phoneA.deviceId, 'lost');
  first.stopBackgroundServices();

  const second = make();
  assert.equal(second.identity.getDevice(phoneA.deviceId)?.status, 'REVOKED');
  assert.equal(login(second, phoneA).success, false);
  assert.equal(login(second, phoneB).success, true);
  assert.equal(login(second, owner).success, true);
});

test('revoke-all invalidates both phones; only the named owner session survives', async () => {
  const s = make();
  const owner = enroll(s, 'owner', OWNER);
  const phoneA = enroll(s, 'phone-a', PHONE);
  const phoneB = enroll(s, 'phone-b', PHONE);
  const ownerSession = login(s, owner).sessionId!;
  const a = login(s, phoneA).sessionId!;
  const b = login(s, phoneB).sessionId!;
  const result = s.identity.revokeAllDevices(owner.deviceId, { keepSessionId: ownerSession });
  assert.equal(result.success, true);
  assert.equal(s.identity.validateDeviceSession(a).valid, false);
  assert.equal(s.identity.validateDeviceSession(b).valid, false);
  assert.equal(s.identity.validateDeviceSession(ownerSession).valid, true);
  assert.equal(login(s, phoneB).success, false);
});

test('cancel: a cancelled task can never be approved later and other pending work is unaffected', async () => {
  const s = make();
  const owner = enroll(s, 'owner', OWNER);
  const ownerSession = login(s, owner).sessionId!;
  const one = await s.submitOperations(ownerSession, 'one', note('one'));
  const two = await s.submitOperations(ownerSession, 'two', note('two'));
  const cancelled = s.cancelTask(one.taskId, ownerSession);
  assert.equal(cancelled.success, true);
  assert.equal(s.getTask(one.taskId)?.state, TaskState.CANCELLED);
  await assert.rejects(() => s.approveTask(one.approvalId!, ownerSession));
  assert.equal(s.getTask(two.taskId)?.state, TaskState.AWAITING_APPROVAL);
  assert.equal(s.personalMemory?.list().length ?? 0, 0, 'nothing was executed');
});

test('personal memory saved after approval is retrievable after a restart', async () => {
  const first = make();
  const owner = enroll(first, 'owner', OWNER);
  const session = login(first, owner).sessionId!;
  const pending = await first.submitOperations(session, 'remember', note('the owner prefers dark mode'));
  const approved = await first.approveTask(pending.approvalId!, session);
  assert.equal(approved.success, true);
  first.stopBackgroundServices();

  const second = make();
  const contents = second.personalMemory?.list().map((m) => m.content) ?? [];
  assert.ok(contents.includes('the owner prefers dark mode'));
  assert.ok(second.personalMemory?.relevant('dark mode', 3).length);
});
