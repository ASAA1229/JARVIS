import { test, describe, beforeEach, afterEach, after } from 'node:test';
import { freePort } from './helpers/freePort.js';
import { acquireDesktopLock } from './helpers/desktopLock.js';
import assert from 'node:assert';
import { JarvisServer } from '../src/server/server.js';
import { JarvisCoreService } from '../src/core/service.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { TaskState, Permission, VerificationOutcome } from '../src/core/types.js';
import { rmSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP_DIR = mkdtempSync(join(tmpdir(), 'jarvis-e2e-recovery-'));
after(() => { rmSync(TMP_DIR, { recursive: true, force: true }); });

process.env.JARVIS_OWNER_CONTROL_TOKEN = 'test-owner-control-token-0123456789abcdef';

const TEST_AUDIT_LOG = `${TMP_DIR}/test_audit_e2e_recovery_${process.pid}.log`;
const TEST_STATE_FILE = `${TMP_DIR}/test_state_e2e_recovery_${process.pid}.json`;
// Re-allocated for every test (see beforeEach): fetch() pools keep-alive sockets per host:port, and a socket
// pooled against a previous test's (already stopped) server on the same port is reset by the next request.
let TEST_PORT = await freePort();
const PORT_RESTART = await freePort();
const PORT_PLACEHOLDER = await freePort();
const PORT_PROBE = await freePort();
const PORT_RESTART2 = await freePort();

function signedHeaders(
  sessionId: string,
  privateKey: string,
  method: string,
  path: string,
  body?: unknown,
): Record<string, string> {
  const timestamp = Date.now();
  const nonce = CryptoUtil.randomToken(16);
  const canonical = CryptoUtil.buildCanonicalRequestString(method, path, sessionId, timestamp, nonce, body);
  const signature = CryptoUtil.signData(canonical, privateKey);
  return {
    'Content-Type': 'application/json',
    'x-session-id': sessionId,
    'x-request-timestamp': String(timestamp),
    'x-request-nonce': nonce,
    'x-request-signature': signature,
  };
}

describe('JARVIS Milestone 6: Live HTTP Runtime, Recovery & Persistence Verification', { concurrency: false }, () => {
  let server: JarvisServer;
  let companionKeypair: { publicKey: string; privateKey: string };
  let companionDeviceId: string;
  let companionSessionId: string;

  function cleanFiles() {
    for (const f of [
      TEST_AUDIT_LOG,
      TEST_STATE_FILE,
      `${TEST_STATE_FILE}.approvals`,
      `${TEST_STATE_FILE}.security`,
      `${TEST_STATE_FILE}.tasks`,
      `${TEST_STATE_FILE}.plugins.json`,
      `${TEST_STATE_FILE}.workflows.json`,
    ]) {
      if (existsSync(f)) rmSync(f, { force: true });
    }
  }

  beforeEach(async () => {
    cleanFiles();
    TEST_PORT = await freePort();

    server = new JarvisServer(TEST_PORT, TEST_AUDIT_LOG, TEST_STATE_FILE);
    await server.start();

    companionKeypair = CryptoUtil.generateEd25519KeyPair();
  });

  afterEach(async () => {
    await server.stop();
    cleanFiles();
  });

  test('E2E-LIVE-01: Full HTTP Lifecycle (Status -> Challenge -> Enroll -> Auth -> Request -> Approve -> Launch -> Revoke)', async () => {
    // The launcher adapter is faked: automated tests never open a real application on the desktop.
    const launched: string[] = [];
    server['jarvis'].appAdapter.launchApp = async (appId: string) => {
      launched.push(appId);
      return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { name: 'Notepad', windowPid: 4242, windowProcess: 'notepad.exe' }, evidence: { verified: true } };
    };

    // 1. Status Check
    const statusRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
    const statusData = await statusRes.json();
    assert.strictEqual(statusData.status, 'ONLINE');
    assert.deepStrictEqual(Object.keys(statusData).sort(), ['checks', 'platform', 'status', 'uptimeSeconds']);
    assert.equal(typeof statusData.platform, 'string');
    assert.equal(typeof statusData.uptimeSeconds, 'number');
    assert.deepStrictEqual(Object.keys(statusData.checks).sort(), ['auditIntegrity', 'identityState']);
    assert.equal(typeof statusData.checks.auditIntegrity, 'boolean');
    assert.equal(typeof statusData.checks.identityState, 'boolean');

    // 2. Generate Enrollment Challenge
    const challengeRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/enrollment/challenge`, { method: 'POST', headers: { 'x-owner-control-token': 'test-owner-control-token-0123456789abcdef' } });
    const challengeData = await challengeRes.json();
    assert.ok(challengeData.challengeToken);

    // 3. Redeem Challenge
    const enrollmentName = 'Android Companion (E2E Test Device)';
    const enrollmentProof = CryptoUtil.signData(
      `ENROLLMENT_PROOF:${challengeData.challengeToken}:${enrollmentName}:${CryptoUtil.sha256(companionKeypair.publicKey)}`,
      companionKeypair.privateKey,
    );
    const redeemRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/enrollment/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeToken: challengeData.challengeToken,
        deviceName: enrollmentName,
        publicKey: companionKeypair.publicKey,
        proofSignature: enrollmentProof,
      }),
    });
    const redeemData = await redeemRes.json();
    assert.strictEqual(redeemData.success, true);
    companionDeviceId = redeemData.deviceId;

    // 4. Authenticate & Create Session
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const sig = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, companionKeypair.privateKey);
    const sessionRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: companionDeviceId,
        signature: sig,
        timestamp,
        nonce,
      }),
    });
    const sessionData = await sessionRes.json();
    assert.strictEqual(sessionData.success, true);
    assert.deepStrictEqual(sessionData.permissions, [Permission.SYSTEM_INFO_READ, Permission.APP_LAUNCH, Permission.DEVICE_MANAGE]);
    companionSessionId = sessionData.sessionId;

    // 5. Submit Read-Only Request (OS Facts)
    const req1Body = { text: 'What is the OS version?' };
    const req1Res = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST',
      headers: signedHeaders(companionSessionId, companionKeypair.privateKey, 'POST', '/api/request', req1Body),
      body: JSON.stringify(req1Body),
    });
    const req1Data = await req1Res.json();
    assert.strictEqual(req1Data.state, 'COMPLETED', `Read-only request failed: ${JSON.stringify(req1Data)}`);
    assert.ok(req1Data.data.platform);

    // 6. Submit State-Changing Request (Launch Notepad)
    const req2Body = { text: 'Please launch Notepad' };
    const req2Res = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST',
      headers: signedHeaders(companionSessionId, companionKeypair.privateKey, 'POST', '/api/request', req2Body),
      body: JSON.stringify(req2Body),
    });
    const req2Data = await req2Res.json();
    assert.strictEqual(req2Data.state, 'AWAITING_APPROVAL');
    assert.ok(req2Data.approvalId);

    // 7. Approve Task via Authorized Session
    const approveBody = { approvalId: req2Data.approvalId };
    const approveRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/approval/approve`, {
      method: 'POST',
      headers: signedHeaders(companionSessionId, companionKeypair.privateKey, 'POST', '/api/approval/approve', approveBody),
      body: JSON.stringify(approveBody),
    });
    const approveData = await approveRes.json();
    assert.strictEqual(launched.length, 1, 'the approved launch reaches the (fake) adapter exactly once');
    assert.strictEqual(approveData.success, true, JSON.stringify(approveData));
    assert.strictEqual(approveData.state, 'COMPLETED', JSON.stringify(approveData));
    assert.strictEqual(approveData.outcome, 'VERIFIED_SUCCESS');
    assert.strictEqual(approveData.verified, true);

    // 8. Revoke Device
    const revokeBody = { deviceId: companionDeviceId };
    const revokeRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/device/revoke`, {
      method: 'POST',
      headers: signedHeaders(companionSessionId, companionKeypair.privateKey, 'POST', '/api/device/revoke', revokeBody),
      body: JSON.stringify(revokeBody),
    });
    const revokeData = await revokeRes.json();
    assert.strictEqual(revokeData.success, true);

    // 9. Subsequent request must be rejected
    const afterRevokeBody = { text: 'What is the OS version?' };
    const reqAfterRevoke = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST',
      headers: signedHeaders(companionSessionId, companionKeypair.privateKey, 'POST', '/api/request', afterRevokeBody),
      body: JSON.stringify(afterRevokeBody),
    });
    assert.strictEqual(reqAfterRevoke.status, 401); // Authentication failures use the correct HTTP status
  });


  test('SEC-API-00: Enrollment challenge rejects requests without owner control authorization', async () => {
    const probePort = PORT_PROBE;
    const probeServer = new JarvisServer(probePort, TEST_AUDIT_LOG + '.owner-auth', TEST_STATE_FILE + '.owner-auth');
    await probeServer.start();
    try {
      const denied = await fetch(`http://127.0.0.1:${probePort}/api/enrollment/challenge`, { method: 'POST' });
      assert.strictEqual(denied.status, 401);
      await denied.arrayBuffer();
    } finally {
      await probeServer.stop();
      for (const path of [TEST_AUDIT_LOG + '.owner-auth', TEST_STATE_FILE + '.owner-auth']) {
        if (existsSync(path)) rmSync(path, { force: true });
      }
    }
  });

  test('SEC-API-CONFIG-01: Placeholder owner token disables enrollment fail-closed', async () => {
    const previousToken = process.env.JARVIS_OWNER_CONTROL_TOKEN;
    const placeholderAuditPath = `${TMP_DIR}/test_placeholder_owner_audit_${process.pid}.log`;
    const placeholderStatePath = `${TMP_DIR}/test_placeholder_owner_state_${process.pid}.json`;
    let placeholderServer: JarvisServer | undefined;
    try {
      process.env.JARVIS_OWNER_CONTROL_TOKEN = 'REPLACE_WITH_A_RANDOM_SECRET';
      placeholderServer = new JarvisServer(PORT_PLACEHOLDER, placeholderAuditPath, placeholderStatePath);
      await placeholderServer.start();
      const response = await fetch(`http://127.0.0.1:${PORT_PLACEHOLDER}/api/enrollment/challenge`, {
        method: 'POST',
        headers: { 'x-owner-control-token': 'REPLACE_WITH_A_RANDOM_SECRET' },
      });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'OWNER_CONTROL_NOT_CONFIGURED');
    } finally {
      await placeholderServer?.stop();
      if (previousToken === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN;
      else process.env.JARVIS_OWNER_CONTROL_TOKEN = previousToken;
      for (const path of [placeholderAuditPath, placeholderStatePath]) {
        if (existsSync(path)) rmSync(path, { force: true });
      }
    }
  });

  test('SEC-API-10: Enrollment rejects a public key without proof of private-key possession', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/enrollment/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeToken: challenge.challengeToken,
        deviceName: 'Invalid Proof Device',
        publicKey: kp.publicKey,
        proofSignature: 'invalid-signature',
      }),
    });
    assert.strictEqual(response.status, 401);
    const deviceId = `dev-${CryptoUtil.sha256(kp.publicKey).substring(0, 16)}`;
    assert.strictEqual(server.getService().identity.getDevice(deviceId), undefined);
  });

  test('SEC-API-01: HUD cannot provision a session without device-bound proof', async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/hud/session`, { method: 'POST' });
    assert.strictEqual(response.status, 503);
    const body = await response.json();
    assert.strictEqual(body.code, 'SECURE_HUD_ENROLLMENT_REQUIRED');
    assert.strictEqual('sessionId' in body, false);
  });

  test('SEC-API-02: Public status endpoint exposes only minimal non-sensitive health telemetry', async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.deepStrictEqual(Object.keys(body).sort(), ['checks', 'platform', 'status', 'uptimeSeconds']);
    assert.strictEqual(body.status, 'ONLINE');
    assert.equal(typeof body.platform, 'string');
    assert.equal(Number.isFinite(body.uptimeSeconds) && body.uptimeSeconds >= 0, true);
    assert.deepStrictEqual(Object.keys(body.checks).sort(), ['auditIntegrity', 'identityState']);
    assert.equal(typeof body.checks.auditIntegrity, 'boolean');
    assert.equal(typeof body.checks.identityState, 'boolean');
  });

  test('SEC-API-03: Audit endpoint denies unauthenticated access', async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/audit`);
    assert.strictEqual(response.status, 401);
  });

  test('SEC-API-04: API rejects malformed JSON, wrong content type, and invalid session payloads', async () => {
    const malformed = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.strictEqual(malformed.status, 400);

    const wrongType = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not-json',
    });
    assert.strictEqual(wrongType.status, 415);

    const missingFields = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(missingFields.status, 400);

    const nullBody = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    assert.strictEqual(nullBody.status, 400);
  });

  test('SEC-API-08: Protected requests require a valid signature over the exact body', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Signed Request Test', kp.publicKey);
    assert.strictEqual(enroll.success, true);
    const sessionTimestamp = Date.now();
    const sessionNonce = CryptoUtil.randomToken(16);
    const sessionSignature = CryptoUtil.signData(`SESSION_REQUEST:${sessionTimestamp}:${sessionNonce}`, kp.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, sessionSignature, sessionTimestamp, sessionNonce);
    assert.strictEqual(session.success, true);

    const signedBody = { text: 'What is the OS version?' };
    const tamperedBody = { text: 'Please launch Notepad' };
    const headers = signedHeaders(session.sessionId!, kp.privateKey, 'POST', '/api/request', signedBody);
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST',
      headers,
      body: JSON.stringify(tamperedBody),
    });
    assert.strictEqual(response.status, 401);
  });

  test('SEC-API-09: A signed API request nonce is single-use', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Request Replay Test', kp.publicKey);
    assert.strictEqual(enroll.success, true);
    const sessionTimestamp = Date.now();
    const sessionNonce = CryptoUtil.randomToken(16);
    const sessionSignature = CryptoUtil.signData(`SESSION_REQUEST:${sessionTimestamp}:${sessionNonce}`, kp.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, sessionSignature, sessionTimestamp, sessionNonce);
    assert.strictEqual(session.success, true);

    const body = { text: 'What is the OS version?' };
    const headers = signedHeaders(session.sessionId!, kp.privateKey, 'POST', '/api/request', body);
    const first = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    assert.strictEqual(first.status, 200);
    const replay = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    assert.strictEqual(replay.status, 401);
  });

  test('SEC-API-07: Fresh session signature cannot be replayed with the same nonce', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Session Replay Test', kp.publicKey);
    assert.strictEqual(enroll.success, true);

    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, kp.privateKey);
    const first = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(first.success, true);

    const replay = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(replay.success, false);
    assert.match(replay.error || '', /nonce has already been used/i);
  });

  test('SEC-API-05: API rejects oversized JSON payloads', async () => {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oversized: 'x'.repeat(70 * 1024) }),
    });
    assert.strictEqual(response.status, 413);
  });

  test('SEC-API-14: Expired approval is rejected over HTTP without execution', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const isolatedKeypair = CryptoUtil.generateEd25519KeyPair();
    const enrollment = server.getService().identity.enrollDevice(
      challenge.challengeToken,
      'Expired Approval Test',
      isolatedKeypair.publicKey,
    );
    assert.strictEqual(enrollment.success, true);

    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(
      `SESSION_REQUEST:${timestamp}:${nonce}`,
      isolatedKeypair.privateKey,
    );
    const session = server.getService().identity.createSession(
      enrollment.deviceId!,
      signature,
      timestamp,
      nonce,
    );
    assert.strictEqual(session.success, true);

    const requestBody = { text: 'Please launch Notepad' };
    const taskResponse = await fetch(`http://127.0.0.1:${TEST_PORT}/api/request`, {
      method: 'POST',
      headers: signedHeaders(session.sessionId!, isolatedKeypair.privateKey, 'POST', '/api/request', requestBody),
      body: JSON.stringify(requestBody),
    });
    assert.strictEqual(taskResponse.status, 200);
    const task = await taskResponse.json();
    assert.strictEqual(task.state, 'AWAITING_APPROVAL');

    const approval = server.getService().policy.getApproval(task.approvalId);
    assert.ok(approval);
    approval.expiresAt = Date.now() - 1;

    const approvalBody = { approvalId: task.approvalId };
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/approval/approve`, {
      method: 'POST',
      headers: signedHeaders(session.sessionId!, isolatedKeypair.privateKey, 'POST', '/api/approval/approve', approvalBody),
      body: JSON.stringify(approvalBody),
    });
    assert.strictEqual(response.status, 409);
    assert.match((await response.json()).error, /expired/i);
    assert.strictEqual(approval.approved, false);
    assert.strictEqual(server.getService().getTask(task.taskId)?.state, TaskState.EXPIRED);
  });

  test('SEC-API-06: Authenticated ordinary device cannot read privileged audit records', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Audit Access Test', companionKeypair.publicKey);
    assert.strictEqual(enroll.success, true);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, companionKeypair.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(session.success, true, JSON.stringify({ enroll, session }));

    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/audit`, {
      headers: signedHeaders(session.sessionId!, companionKeypair.privateKey, 'GET', '/api/audit'),
    });
    assert.strictEqual(response.status, 403);
  });

  test('SEC-API-13: Privileged audit responses redact sensitive fields and omit chain internals', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge([
      Permission.SYSTEM_INFO_READ,
      Permission.DEVICE_MANAGE,
    ]);
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Privileged Audit Test', kp.publicKey);
    assert.strictEqual(enroll.success, true);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, kp.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(session.success, true, JSON.stringify({ enroll, session }));

    server.getService().audit.record('API_REDACTION_TEST', {
      requestText: 'private request body',
      nested: [{ signature: 'private signature' }],
    });
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/audit`, {
      headers: signedHeaders(session.sessionId!, kp.privateKey, 'GET', '/api/audit'),
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    const serialized = JSON.stringify(body);
    assert.strictEqual(serialized.includes('private request body'), false);
    assert.strictEqual(serialized.includes('private signature'), false);
    assert.strictEqual(serialized.includes('"hash"'), false);
    assert.strictEqual(serialized.includes('"prevHash"'), false);
  });

  test('SEC-API-11: Reject endpoint returns a stable not-found response for unknown approvals', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Reject Route Test', kp.publicKey);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, kp.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(session.success, true, JSON.stringify({ enroll, session }));

    const body = { approvalId: 'appr-does-not-exist' };
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/approval/reject`, {
      method: 'POST',
      headers: signedHeaders(session.sessionId!, kp.privateKey, 'POST', '/api/approval/reject', body),
      body: JSON.stringify(body),
    });
    assert.strictEqual(response.status, 404);
  });

  test('SEC-API-12: Ordinary device cannot revoke a different device', async () => {
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Revocation Permission Test', kp.publicKey);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const signature = CryptoUtil.signData(`SESSION_REQUEST:${timestamp}:${nonce}`, kp.privateKey);
    const session = server.getService().identity.createSession(enroll.deviceId!, signature, timestamp, nonce);
    assert.strictEqual(session.success, true, JSON.stringify({ enroll, session }));

    const body = { deviceId: 'dev-another-device', reason: 'unauthorized cross-device revoke attempt' };
    const response = await fetch(`http://127.0.0.1:${TEST_PORT}/api/device/revoke`, {
      method: 'POST',
      headers: signedHeaders(session.sessionId!, kp.privateKey, 'POST', '/api/device/revoke', body),
      body: JSON.stringify(body),
    });
    assert.strictEqual(response.status, 403);
  });

  test('RECOVER-01: Persistent device revocation remains enforced after server restart', async () => {
    // 1. Enroll and then revoke a device
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Phone Persist Test', kp.publicKey);
    assert.strictEqual(enroll.success, true);

    const ts = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const sig = CryptoUtil.signData(`SESSION_REQUEST:${ts}:${nonce}`, kp.privateKey);
    const sess = server.getService().identity.createSession(enroll.deviceId!, sig, ts, nonce);
    assert.strictEqual(sess.success, true);

    // Revoke device
    server.getService().identity.revokeDevice(enroll.deviceId!, 'Revoked for restart test');

    // 2. Simulate Host Restart: Stop server and instantiate fresh server pointing to same state file
    await server.stop();

    const restartedServer = new JarvisServer(PORT_RESTART, TEST_AUDIT_LOG, TEST_STATE_FILE);
    await restartedServer.start();

    try {
      // Confirm device is still recognized as REVOKED
      const device = restartedServer.getService().identity.getDevice(enroll.deviceId!);
      assert.ok(device);
      assert.strictEqual(device.status, 'REVOKED');

      // Attempting session creation on restarted server must be rejected
      const ts2 = Date.now();
      const nonce2 = CryptoUtil.randomToken(16);
      const sig2 = CryptoUtil.signData(`SESSION_REQUEST:${ts2}:${nonce2}`, kp.privateKey);
      const sessAfterRestart = restartedServer.getService().identity.createSession(enroll.deviceId!, sig2, ts2, nonce2);
      assert.strictEqual(sessAfterRestart.success, false);
      assert.match(sessAfterRestart.error || '', /Device is revoked/);
    } finally {
      await restartedServer.stop();
    }
  });

  test('RECOVER-03: Corrupt persisted device state blocks enrollment and session creation', async () => {
    await server.stop();
    writeFileSync(TEST_STATE_FILE, '{ invalid-json', 'utf-8');
    server = new JarvisServer(PORT_RESTART2, TEST_AUDIT_LOG, TEST_STATE_FILE);
    await server.start();

    const challenge = server.getService().identity.createEnrollmentChallenge();
    const enroll = server.getService().identity.enrollDevice(
      challenge.challengeToken,
      'Must Not Enroll',
      companionKeypair.publicKey,
    );
    assert.strictEqual(enroll.success, false);
    assert.match(enroll.error || '', /state is unhealthy/i);
    const health = await fetch(`http://127.0.0.1:${PORT_RESTART2}/api/status`);
    assert.strictEqual(health.status, 200);
    assert.strictEqual((await health.json()).status, 'DEGRADED');
  });

  test('RECOVER-02: Compromised audit chain causes fail-closed execution block', async () => {
    // 1. Enroll valid device and establish session
    const challenge = server.getService().identity.createEnrollmentChallenge();
    const kp = CryptoUtil.generateEd25519KeyPair();
    const enroll = server.getService().identity.enrollDevice(challenge.challengeToken, 'Audit Compromise Device', kp.publicKey);
    const ts = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const sig = CryptoUtil.signData(`SESSION_REQUEST:${ts}:${nonce}`, kp.privateKey);
    const sess = server.getService().identity.createSession(enroll.deviceId!, sig, ts, nonce);

    // Initial query succeeds
    const initialRes = await server.getService().submitRequest(sess.sessionId!, 'Check memory');
    assert.strictEqual(initialRes.state, TaskState.COMPLETED);

    // 2. Corrupt audit chain intentionally in-memory
    const records = server.getService().audit.getRecords() as unknown as { hash: string }[];
    records[0].hash = '0000000000000000000000000000000000000000000000000000000000000000';

    // 3. Subsequent execution must fail-closed due to audit integrity violation
    const compromisedRes = await server.getService().submitRequest(sess.sessionId!, 'Check memory');
    assert.strictEqual(compromisedRes.state, TaskState.FAILED);
    assert.match(compromisedRes.message, /Audit chain integrity violation/);
    const health = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
    assert.strictEqual((await health.json()).status, 'DEGRADED');
  });
});
