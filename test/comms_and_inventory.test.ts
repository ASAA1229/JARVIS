import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommunicationsAdapter, parseEmailDraft } from '../src/adapters/communications.js';
import { LocalHeuristicPlanner } from '../src/planner/planner.js';
import { ApprovalConfirmationRequiredError, JarvisCoreService } from '../src/core/service.js';
import { CryptoUtil } from '../src/crypto/crypto.js';
import { Permission, TaskState, VerificationOutcome } from '../src/core/types.js';
import { WindowsAppLauncherAdapter } from '../src/adapters/windowsAppLauncher.js';

test('email drafts are validated and never reported as sent', async () => {
  assert.equal(parseEmailDraft({ to: 'not-an-email', subject: 'Hi', body: 'Hello' }).ok, false);
  const adapter = new CommunicationsAdapter();
  const result = await adapter.handoffEmail({
    to: 'owner@example.com',
    subject: 'Review',
    body: 'Please review this draft.',
  });
  assert.equal(result.success, true);
  assert.equal(result.outcome, VerificationOutcome.PARTIAL_SUCCESS);
  assert.equal(result.evidence.deliveryVerified, false);
  assert.equal((result.data as { sent?: boolean }).sent, false);
});

test('planner requires a complete email draft and refuses silent send', async () => {
  const planner = new LocalHeuristicPlanner();
  const context = { requesterName: 'owner', timestamp: Date.now() };
  const incomplete = await planner.generatePlan('send an email to the team', context);
  assert.equal(incomplete.operations.length, 0);
  assert.match(incomplete.explanation, /will not send/i);
  const complete = await planner.generatePlan('draft email to owner@example.com subject "Hello" body "Please review"', context);
  assert.equal(complete.operations[0]?.operation, 'comms:handoff_email');
  assert.equal(complete.operations[0]?.parameters.to, 'owner@example.com');
});

test('unsupported communications channels are explicit failures', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('send an SMS to Alice', { requesterName: 'owner', timestamp: Date.now() });
  assert.equal(plan.operations[0]?.operation, 'comms:unsupported');
  // WhatsApp now has an adapter, but a send to a contact name is never guessed: no operation, ask for the number.
  const named = await planner.generatePlan('send a WhatsApp message to Alice', { requesterName: 'owner', timestamp: Date.now() });
  assert.deepEqual(named.operations, []);
  assert.match(named.explanation, /\+<country code><number>/);
  assert.match(named.uncertainty ?? '', /exact recipient alias and message text/i);
  const adapter = new CommunicationsAdapter();
  const result = adapter.unsupported('sms');
  assert.equal(result.success, false);
  assert.equal(result.failureKind, 'unsupported');
  assert.equal(result.evidence.deliveryVerified, false);
});

test('opening WhatsApp launches the installed application instead of the communications fallback', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('open WhatsApp', { requesterName: 'owner', timestamp: Date.now() });
  assert.equal(plan.operations[0]?.operation, 'app:launch');
  assert.deepEqual(plan.operations[0]?.parameters, { appId: 'WhatsApp' });
});

test('complete WhatsApp requests bind an exact contact alias and message to an approved draft handoff', async () => {
  const planner = new LocalHeuristicPlanner();
  const plan = await planner.generatePlan('send msg to Abhi through WhatsApp saying "I am on my way"', {
    requesterName: 'owner', timestamp: Date.now(),
  });
  assert.equal(plan.operations[0]?.operation, 'comms:handoff_whatsapp');
  assert.deepEqual(plan.operations[0]?.parameters, { recipientAlias: 'Abhi', message: 'I am on my way' });
  assert.equal(planner.validatePlanSchema(plan).valid, true);

  // Isolated state: the default constructor paths would write ./data/workflows.json (caught by the data guard).
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-whatsapp-policy-'));
  try {
    const rule = new JarvisCoreService(new LocalHeuristicPlanner(), join(directory, 'audit.log'), join(directory, 'state.json'))
      .policy.describeOperation('comms:handoff_whatsapp');
    assert.equal(rule?.requiresApproval, true);
    assert.equal(rule?.riskTier, 'HIGH');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('WhatsApp handoff resolves a local alias and opens a prefilled draft without sending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-whatsapp-'));
  const contactPath = join(directory, 'contacts.json');
  const previousEnabled = process.env.JARVIS_ENABLE_OS_HANDOFF;
  const previousCi = process.env.CI;
  let openedUrl = '';
  try {
    writeFileSync(contactPath, JSON.stringify({ "Abhi": '+919876543210' }));
    process.env.JARVIS_ENABLE_OS_HANDOFF = '1';
    delete process.env.CI;
    const adapter = new CommunicationsAdapter(contactPath, async (url) => { openedUrl = url; });
    const result = await adapter.handoffWhatsApp({ recipientAlias: 'abhi', message: 'I am on my way' });
    assert.equal(result.success, true);
    assert.equal(result.outcome, VerificationOutcome.PARTIAL_SUCCESS);
    assert.match(openedUrl, /^https:\/\/wa\.me\/919876543210\?text=/);
    assert.equal(new URL(openedUrl).searchParams.get('text'), 'I am on my way');
    assert.equal((result.data as { sent: boolean }).sent, false);
    assert.equal(result.evidence.deliveryVerified, false);
  } finally {
    if (previousEnabled === undefined) delete process.env.JARVIS_ENABLE_OS_HANDOFF;
    else process.env.JARVIS_ENABLE_OS_HANDOFF = previousEnabled;
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('WhatsApp handoff refuses unknown aliases and never opens a link for them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-whatsapp-'));
  const contactPath = join(directory, 'contacts.json');
  const previousEnabled = process.env.JARVIS_ENABLE_OS_HANDOFF;
  const previousCi = process.env.CI;
  let opened = false;
  try {
    writeFileSync(contactPath, JSON.stringify({ "Alice": '+12025550123' }));
    process.env.JARVIS_ENABLE_OS_HANDOFF = '1';
    // CI=true disables OS handoff entirely, which would stop before the alias lookup this test exercises.
    delete process.env.CI;
    const adapter = new CommunicationsAdapter(contactPath, async () => { opened = true; });
    const result = await adapter.handoffWhatsApp({ recipientAlias: 'Abhi', message: 'Hello' });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /not configured/i);
    assert.equal(opened, false);
  } finally {
    if (previousEnabled === undefined) delete process.env.JARVIS_ENABLE_OS_HANDOFF;
    else process.env.JARVIS_ENABLE_OS_HANDOFF = previousEnabled;
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('app inventory lists allowlisted capabilities without launching', async () => {
  const inventory = await new WindowsAppLauncherAdapter().inventory();
  assert.equal(inventory.success, true);
  const data = inventory.data as { allowlisted: Array<{ applicationId: string; supportedOperations: string[] }> };
  assert.ok(data.allowlisted.some((app) => app.applicationId === 'notepad' && app.supportedOperations.includes('app:launch')));
});

test('email handoff is policy-gated, parameter-bound and needs the exact word "approved"', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-comms-'));
  try {
    const jarvis = new JarvisCoreService(new LocalHeuristicPlanner(), join(directory, 'audit.log'), join(directory, 'devices.json'));
    const keyPair = CryptoUtil.generateEd25519KeyPair();
    const challenge = jarvis.identity.createEnrollmentChallenge([Permission.SYSTEM_INFO_READ, Permission.APP_LAUNCH]);
    const enrolled = jarvis.identity.enrollDevice(challenge.challengeToken, 'Comms Device', keyPair.publicKey);
    const timestamp = Date.now();
    const nonce = CryptoUtil.randomToken(16);
    const session = jarvis.identity.createSession(
      enrolled.deviceId!,
      CryptoUtil.signData('SESSION_REQUEST:' + timestamp + ':' + nonce, keyPair.privateKey),
      timestamp,
      nonce,
    );
    const pending = await jarvis.submitRequest(session.sessionId!, 'draft email to owner@example.com subject "Hello" body "Please review"');
    assert.equal(pending.state, TaskState.AWAITING_APPROVAL);
    // A signed approve action alone is refused: email needs the exact word "approved".
    for (const word of [undefined, 'yes', 'Approved', 'approve', 'approved!']) {
      await assert.rejects(jarvis.approveTask(pending.approvalId!, session.sessionId!, word), ApprovalConfirmationRequiredError);
    }
    assert.equal(jarvis.listTasks().find((task) => task.approvalId === pending.approvalId)?.state, TaskState.AWAITING_APPROVAL);
    assert.equal(jarvis.policy.getApproval(pending.approvalId!)?.consumed ?? false, false);
    const approved = await jarvis.approveTask(pending.approvalId!, session.sessionId!, 'approved');
    assert.equal(approved.state, TaskState.PARTIAL);
    assert.equal(approved.outcome, VerificationOutcome.PARTIAL_SUCCESS);
    assert.equal((approved.data as { sent?: boolean }).sent, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
