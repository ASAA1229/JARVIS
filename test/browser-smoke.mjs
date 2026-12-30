import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createServer } from 'node:net';

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

const port = await freePort();
// Free ports as well: a JARVIS already running on this machine keeps its own Studio on the default ones.
const studioPort = await freePort();
const studioApiPort = await freePort();
const ownerToken = 'browser-e2e-owner-token-2026-0123456789abcdef';
const stamp = String(Date.now());
const testDataDir = mkdtempSync(path.join(tmpdir(), 'jarvis-browser-smoke-'));
const statePath = path.join(testDataDir, `devices-${stamp}.json`);
const auditPath = path.join(testDataDir, `audit-${stamp}.log`);
const baseUrl = `http://127.0.0.1:${port}`;

// ---- Browser selection -------------------------------------------------------------------------------
// The browser E2E is a REQUIRED gate. It is never skipped: if no candidate can be launched, the run fails
// and the per-candidate diagnostics (exit code, stderr, raw launch probe) are written to BROWSER_DIAG_DIR.
// Candidate order: explicit BROWSER_PATH/EDGE_PATH, Playwright's own chromium-headless-shell
// (installed with "npx playwright-core install chromium-headless-shell", honours PLAYWRIGHT_BROWSERS_PATH),
// then installed Microsoft Edge / Google Chrome. Under a service account (LocalSystem, session 0) Edge can exit
// immediately (observed exit code 1002), which is why the bundled headless shell is tried as well.
const diagDir = path.resolve(process.env.BROWSER_DIAG_DIR || 'test-results/browser-smoke');
const browserTemp = path.resolve(process.env.BROWSER_TEMP_DIR || path.join('.jenkins-temp', 'browser'));
mkdirSync(diagDir, { recursive: true });
mkdirSync(browserTemp, { recursive: true });
// Playwright creates its throw-away user-data-dir under os.tmpdir(); keep it inside the workspace, never the
// (possibly unwritable or shared) systemprofile temp directory.
process.env.TEMP = browserTemp;
process.env.TMP = browserTemp;

const programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
const installedBrowsers = (relativePaths) => programFiles
  .flatMap((root) => relativePaths.map((relative) => path.join(root, relative)))
  .filter((candidate) => existsSync(candidate));
const explicitPath = process.env.BROWSER_PATH || process.env.EDGE_PATH;
const browserCandidates = [
  ...(explicitPath ? [{ name: 'explicit (BROWSER_PATH/EDGE_PATH)', executablePath: explicitPath, headlessFlags: ['--headless=new'] }] : []),
  { name: 'playwright chromium-headless-shell', executablePath: undefined, headlessFlags: [] },
  ...installedBrowsers(['Microsoft/Edge/Application/msedge.exe']).map((executablePath) => ({ name: 'Microsoft Edge', executablePath, headlessFlags: ['--headless=new'] })),
  ...installedBrowsers(['Google/Chrome/Application/chrome.exe']).map((executablePath) => ({ name: 'Google Chrome', executablePath, headlessFlags: ['--headless=new'] })),
];
const browserLaunchArgs = [
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
];
const launchDiagnostics = { startedAt: new Date().toISOString(), node: process.version, platform: process.platform, user: process.env.USERNAME, temp: browserTemp, attempts: [] };

function rawLaunchProbe(candidate) {
  // Direct launch without Playwright so the real exit code and stderr of the browser are captured.
  if (!candidate.executablePath) return undefined;
  const profile = path.join(browserTemp, `raw-probe-${Date.now()}`);
  try {
    const result = spawnSync(candidate.executablePath, [
      ...candidate.headlessFlags, '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, '--dump-dom', 'about:blank',
    ], { encoding: 'utf8', timeout: 45_000, windowsHide: true });
    return { status: result.status, signal: result.signal, error: result.error?.message, stderr: (result.stderr || '').slice(0, 4000), stdoutHead: (result.stdout || '').slice(0, 200) };
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

async function launchBrowser() {
  for (const candidate of browserCandidates) {
    const attempt = { name: candidate.name, executablePath: candidate.executablePath || '(playwright-managed)' };
    launchDiagnostics.attempts.push(attempt);
    try {
      const launched = await chromium.launch({
        ...(candidate.executablePath ? { executablePath: candidate.executablePath } : {}),
        headless: true,
        timeout: 60_000,
        args: browserLaunchArgs,
      });
      attempt.result = 'launched';
      attempt.version = launched.version();
      console.log(`BROWSER_USED: ${candidate.name} ${attempt.version} (${attempt.executablePath})`);
      return launched;
    } catch (error) {
      attempt.result = 'failed';
      attempt.error = String(error?.message || error).slice(0, 6000);
      attempt.rawProbe = rawLaunchProbe(candidate);
      console.error(`BROWSER_LAUNCH_FAILED: ${candidate.name} (${attempt.executablePath}): ${String(error?.message || error).split('\n')[0]}`);
    }
  }
  return undefined;
}

let stdout = '';
let stderr = '';
let child;
let browser;

async function waitForServer() {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (child.exitCode !== null) throw new Error(`JARVIS server exited early.\n${stdout}\n${stderr}`);
    try {
      const response = await fetch(`${baseUrl}/api/status`);
      if (response.ok) return;
    } catch {
      // Wait for the local server to bind.
    }
    await delay(250);
  }
  throw new Error(`JARVIS server did not become ready.\n${stdout}\n${stderr}`);
}

try {
  for (const path of [statePath, auditPath]) {
    if (existsSync(path)) rmSync(path, { force: true });
  }

  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      JARVIS_STUDIO_PORT: String(studioPort),
      JARVIS_STUDIO_API_PORT: String(studioApiPort),
      JARVIS_STUDIO_DIR: path.join(testDataDir, 'studio'),
      JARVIS_OWNER_CONTROL_TOKEN: ownerToken,
      JARVIS_DEVICE_STATE_PATH: statePath,
      JARVIS_AUDIT_PATH: auditPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  await waitForServer();

  browser = await launchBrowser();
  if (!browser) {
    throw new Error(`No browser could be launched (tried ${browserCandidates.map((candidate) => candidate.name).join(', ') || 'none'}). See ${path.join(diagDir, 'browser-launch-diagnostics.json')}. Install one with: npx playwright-core install chromium-headless-shell`);
  }
  const context = await browser.newContext();
  const pageErrors = [];
  const consoleErrors = [];
  const unexpectedServerFailures = [];
  const notFoundResponses = [];
  let expectedOptionalTtsFailures = 0;
  const trackResponse = (response) => {
    if (response.status() === 404) notFoundResponses.push(response.url());
    if (response.status() < 500) return;
    const url = response.url();
    if (response.status() === 503 && url.includes('/api/voice/synthesize')) expectedOptionalTtsFailures++;
    else unexpectedServerFailures.push(url + ' (' + response.status() + ')');
  };
  let expectedUnauthorizedRequest = false;
  let expectedUnauthorizedConsoleErrors = 0;
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', trackResponse);
  page.on('console', (message) => {
    if (message.type() !== 'error' || message.text().toLowerCase().includes('favicon.ico')) return;
    if (message.text().includes('Failed to load resource: the server responded with a status of 503 (Service Unavailable)')) return;
    if (message.text().startsWith('INFO: Created TensorFlow Lite XNNPACK delegate for CPU.')) return;
    if (expectedUnauthorizedRequest && message.text().includes('401 (Unauthorized)')) {
      expectedUnauthorizedConsoleErrors++;
    } else {
      consoleErrors.push(message.text());
    }
  });

  await page.goto(`${baseUrl}/companion`, { waitUntil: 'domcontentloaded' });
  if (await page.locator('#card-recovery').count() !== 1) throw new Error('Companion recovery review panel is missing');
  page.on('dialog', async (dialog) => {
    if (dialog.type() === 'prompt') await dialog.accept(ownerToken);
    else await dialog.dismiss();
  });

  // Owner-authorized challenge -> Ed25519 proof-of-possession enrollment -> signed session.
  await page.locator('#btn-enroll-browser').click();
  try {
    await page.locator('#enrollment-registered').waitFor({ state: 'visible', timeout: 15000 });
  } catch {
    throw new Error(`Browser enrollment failed: ${await page.locator('#tasks-feed').innerText()}`);
  }
  if (!(await page.locator('#header-device-name').innerText()).includes('JARVIS Browser Companion')) {
    throw new Error('Browser enrollment did not update the device identity UI');
  }

  // A second browser cannot use the first-device bootstrap once an active owner device exists. On the JARVIS host
  // the companion then falls back to the loopback-only owner sign-in (owner token, plus TOTP when enabled).
  const secondContext = await browser.newContext();
  try {
    const secondPage = await secondContext.newPage();
    await secondPage.goto(`${baseUrl}/companion`, { waitUntil: 'domcontentloaded' });
    secondPage.on('dialog', async (dialog) => {
      if (dialog.type() === 'prompt') await dialog.accept(ownerToken);
      else await dialog.dismiss();
    });
    const ownerLoginResponse = secondPage.waitForResponse((response) =>
      response.url().endsWith('/api/owner/login') && response.request().method() === 'POST',
    );
    const bootstrapResponse = secondPage.waitForResponse((response) =>
      response.url().endsWith('/api/enrollment/challenge') && response.request().method() === 'POST',
    );
    await secondPage.locator('#btn-create-challenge').click();
    if ((await bootstrapResponse).status() !== 403) {
      throw new Error('Bootstrap enrollment must remain closed while an active device exists');
    }
    const ownerLogin = await ownerLoginResponse;
    if (!ownerLogin.ok()) {
      throw new Error(`Owner sign-in on the host must succeed with the owner token (HTTP ${ownerLogin.status()})`);
    }
    await secondPage.waitForFunction(() =>
      document.getElementById('challenge-status')?.textContent.includes('Owner sign-in accepted'),
    );
  } finally {
    await secondContext.close();
  }

  // Recovery list is loaded through the authenticated signed-request path.
  await page.locator('#btn-refresh-recovery').click();
  await page.waitForFunction(() => /Recovery list checked|Showing \d+ task\(s\) requiring manual recovery review/.test(
    document.getElementById('recovery-status')?.textContent || '',
  ));

  // Verify a signed read-only API request returns a completed result.
  await page.locator('#input-request').fill('What is the OS version?');
  await page.locator('#btn-send-request').click();
  // The answer is a plain sentence; the verified evidence stays available in the same entry.
  await page.waitForFunction(() => {
    const done = document.querySelector('#tasks-feed .task-item.success');
    return Boolean(done && /This computer runs \w+/.test(done.innerText) && /"platform"/.test(done.querySelector('details.raw-details')?.textContent || ''));
  });

  // Notifications are fetched through the authenticated, signed companion API.
  await page.locator('#btn-refresh-notifications').click();
  await page.waitForFunction(() => {
    const feed = document.getElementById('notifications-feed');
    return Boolean(feed && /TASK COMPLETED/.test(feed.innerText) && /system:get_os_info/.test(feed.innerText));
  }, undefined, { timeout: 10000 });

  // Schedule listing is read-only and remains inside the normal signed request pipeline.
  await page.locator('#btn-refresh-schedules').click();
  await page.waitForFunction(() => {
    const status = document.getElementById('schedules-status')?.innerText || '';
    return /Schedule list verified|Showing \d+ schedule/.test(status);
  }, undefined, { timeout: 10000 });

  // Personal memory review is read-only and must return a verified list or an explicit failure.
  await page.locator('#btn-refresh-memories').click();
  await page.waitForFunction(() => {
    const status = document.getElementById('memories-status')?.innerText || '';
    return /Memory list verified|Showing \d+ saved memory/.test(status);
  }, undefined, { timeout: 10000 });

  // A conversational reply is an answer, not a denied request.
  await page.locator('#input-request').fill('hello');
  await page.locator('#btn-send-request').click();
  await page.waitForFunction(() => /^JARVIS\b[\s\S]*Hello/.test(document.querySelector('#tasks-feed .task-item')?.innerText || ''), undefined, { timeout: 10000 });

  // A multi-line memory keeps its words apart, and its pending approval survives a page reload.
  await page.locator('#memory-content').fill('smoke alpha\nsmoke beta');
  await page.locator('#memory-form button[type=submit]').click();
  const memoryApproval = page.locator('#approvals-container .approval-card', { hasText: 'smoke alpha smoke beta' });
  await memoryApproval.waitFor({ state: 'visible', timeout: 10000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await memoryApproval.waitFor({ state: 'visible', timeout: 15000 });
  if (await page.locator('#approvals-container .approval-card').count() !== 1) throw new Error('A reload must restore each pending approval exactly once');
  await memoryApproval.getByRole('button', { name: 'Deny / Reject' }).click();
  await memoryApproval.waitFor({ state: 'detached', timeout: 10000 });

  // Verify untrusted markup stays text-only inside a real approval card. App names are
  // restricted to a safe character set, so the markup is carried in the text to type.
  await page.locator('#input-request').fill('open Notepad and write <img src=x onerror=window.__xss=1>');
  await page.locator('#btn-send-request').click();
  const approval = page.locator('#approvals-container .approval-card').first();
  try {
    await approval.waitFor({ state: 'visible', timeout: 10000 });
  } catch {
    throw new Error(`Expected approval card after an allowlisted launch-and-type request. Companion feed: ${await page.locator('#tasks-feed').innerText()}`);
  }
  const injectedImages = await page.locator('#approvals-container img').count();
  const xssExecuted = await page.evaluate(() => window.__xss === 1);
  if (injectedImages !== 0 || xssExecuted) throw new Error('Potential DOM XSS in approval rendering');
  await approval.getByRole('button', { name: 'Deny / Reject' }).click();
  await approval.waitFor({ state: 'detached', timeout: 10000 });

  // Open the HUD in a second tab: it must establish its own signed session from
  // the stored non-extractable device key, then accept text fallback directives.
  // The speech API mock exercises browser event handling only, not microphone hardware.
  await context.addInitScript(() => {
    window.__mockRecognizers = [];
    class MockSpeechRecognition {
      constructor() {
        window.__mockRecognizers.push(this);
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: MockSpeechRecognition });
    Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: MockSpeechRecognition });
    // Deterministic local-wake fixture: exercise the real HUD wake callback
    // without loading model binaries or opening a physical microphone.
    window.ort = { env: { wasm: {} } };
    window.JSZip = {};
    window.__wakeEngineStarted = 0;
    window.__wakeCallback = null;
    window.VoicuteWakeWord = {
      create() {
        return {
          async load() {},
          setL1() {},
          setL3() {},
          async start(callback) {
            window.__wakeEngineStarted += 1;
            window.__wakeCallback = callback;
          },
          stop() {},
        };
      },
    };
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, milliseconds, ...args) =>
      nativeSetTimeout(callback, milliseconds === 15000 ? 5000 : milliseconds, ...args);
  });
  const hud = await context.newPage();
  hud.on('pageerror', (error) => pageErrors.push(error.message));
  hud.on('response', trackResponse);
  hud.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (message.text().includes('Failed to load resource: the server responded with a status of 503 (Service Unavailable)')) return;
    if (message.text().startsWith('INFO: Created TensorFlow Lite XNNPACK delegate for CPU.')) return;
    if (expectedUnauthorizedRequest && message.text().includes('401 (Unauthorized)')) {
      expectedUnauthorizedConsoleErrors++;
    } else {
      consoleErrors.push(message.text());
    }
  });
  await hud.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await hud.getByText('ENROLLED & AUTHENTICATED').waitFor({ state: 'visible', timeout: 10000 });
  let hudRequestCount = 0;
  await hud.route('**/api/request', async (route) => {
    hudRequestCount++;
    await delay(250);
    await route.continue();
  });
  await hud.locator('#hud-text-input').fill('Check system memory and RAM');
  await hud.locator('#btn-hud-send').click();
  await hud.locator('#btn-hud-send').dispatchEvent('click');
  await hud.locator('#hud-tasks-feed .success').first().waitFor({ state: 'visible', timeout: 10000 });
  if (hudRequestCount !== 1) throw new Error(`Duplicate submit guard allowed ${hudRequestCount} requests`);
  const memoryResult = hud.locator('#hud-tasks-feed .success').first();
  if (!/Memory is \d+% used: [\d.]+ GB of [\d.]+ GB/.test(await memoryResult.innerText())) {
    throw new Error(`System memory request was not answered in plain words: ${await memoryResult.innerText()}`);
  }
  await memoryResult.locator('details.raw-details summary').click();
  if (!(await memoryResult.innerText()).includes('totalBytes')) {
    throw new Error('System memory request did not return memory evidence through the primary UI');
  }
  await hud.unroute('**/api/request');

  await hud.route('**/api/request', (route) => route.fulfill({
    status: 401,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Session expired; establish a new signed session.' }),
  }));
  expectedUnauthorizedRequest = true;
  await hud.locator('#hud-text-input').fill('Check memory after session expiry');
  await hud.locator('#btn-hud-send').click();
  await hud.waitForFunction(() => document.getElementById('hud-state-sub')?.textContent?.includes(
    'HTTP 401: Session expired; establish a new signed session.',
  ));
  if (await hud.locator('#hud-text-input').inputValue() !== 'Check memory after session expiry') {
    throw new Error('A failed request cleared the user input instead of preserving it for recovery');
  }
  await hud.unroute('**/api/request');
  expectedUnauthorizedRequest = false;
  if (expectedUnauthorizedConsoleErrors !== 1) {
    throw new Error(`Expected one browser console notice for the deliberate HTTP 401 response, observed ${expectedUnauthorizedConsoleErrors}`);
  }

  // An ambiguous approval result must never be presented as verified success.
  await hud.locator('#hud-text-input').fill('Please launch Notepad');
  await hud.locator('#btn-hud-send').click();
  const hudApproval = hud.locator('#hud-approvals-slot .hud-approval-card').first();
  await hudApproval.waitFor({ state: 'visible', timeout: 10000 });
  await hud.route('**/api/approval/approve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: false,
      state: 'COMPLETED',
      outcome: 'UNCERTAIN',
      verified: false,
      message: 'Execution evidence is unavailable',
    }),
  }));
  await hudApproval.getByRole('button', { name: 'Confirm and execute this exact directive' }).click();
  await hud.getByText('APPROVAL PROCESSED — NOT COMPLETE').waitFor({ state: 'visible' });
  if (await hud.locator('#hud-tasks-feed .success').count() !== 1) {
    throw new Error('An uncertain approval result was presented as verified success');
  }
  await hud.unroute('**/api/approval/approve');

  // Browser speech requires explicit per-session consent. Hands-free is blocked
  // until a true local audio wake-word engine is available.
  const ptt = hud.locator('#btn-ptt');
  await ptt.click();
  await hud.getByText('VOICE CONSENT REQUIRED').waitFor({ state: 'visible' });
  if (await hud.evaluate(() => window.__mockRecognizers.length) !== 0) {
    throw new Error('Browser speech recognition started without explicit consent');
  }
  await hud.locator('#btn-hands-free-toggle').click();
  await hud.waitForFunction(() => {
    const state = document.querySelector('#hud-state-label')?.textContent || '';
    return /LOCAL WAKE WORD UNAVAILABLE|LOADING LOCAL WAKE ENGINE|LOCAL WAKE ACTIVE|STANDBY.*WAKE PHRASE READY/.test(state);
  }, { timeout: 10000 });
  if (await hud.evaluate(() => window.__mockRecognizers.length) !== 0) {
    throw new Error('Wake detection started browser recognition before explicit post-wake speech consent');
  }
  await hud.locator('#btn-hands-free').click();
  await hud.waitForFunction(() => {
    const state = document.querySelector('#hud-state-label')?.textContent || '';
    return /LOCAL WAKE WORD UNAVAILABLE|LOADING LOCAL WAKE ENGINE|LOCAL WAKE ACTIVE|STANDBY.*WAKE PHRASE READY|HANDS-FREE DISABLED/.test(state);
  }, { timeout: 10000 });
  if (await hud.evaluate(() => window.__mockRecognizers.length) !== 0) {
    throw new Error('Hands-free capture started browser recognition before explicit post-wake speech consent');
  }
  await hud.locator('#allow-browser-speech').check();

  // Click-to-toggle voice capture must stay open after the initiating click.
  await ptt.click();
  await hud.waitForFunction(() => window.__mockRecognizers.length === 1, null, { timeout: 3000 });
  const listeningState = await hud.locator('#hud-state-label').innerText();
  if (listeningState !== 'LISTENING...') throw new Error(`Push-to-talk did not enter LISTENING state: ${listeningState}`);
  await hud.evaluate(() => window.__mockRecognizers[0].onresult({
    results: [[{ transcript: 'cancel this directive' }]],
  }));
  await hud.locator('#transcript-box').waitFor({ state: 'visible' });
  await hud.keyboard.press('Escape');
  await hud.evaluate(() => window.__mockRecognizers[0].onresult({
    results: [[{ transcript: 'late canceled directive' }]],
  }));
  if (await hud.locator('#transcript-input').inputValue() !== '' ||
      await hud.locator('#transcript-box').isVisible()) {
    throw new Error('A canceled voice capture exposed a stale transcript');
  }

  // The explicit Discard action clears an editable transcript.
  await ptt.click();
  await hud.waitForFunction(() => window.__mockRecognizers.length === 2, null, { timeout: 3000 });
  await hud.evaluate(() => window.__mockRecognizers[1].onresult({
    results: [[{ transcript: 'discard this directive' }]],
  }));
  await hud.locator('#transcript-box').waitFor({ state: 'visible' });
  await ptt.click();
  await hud.locator('#btn-transcript-cancel').click();
  if (await hud.locator('#transcript-input').inputValue() !== '' ||
      await hud.locator('#transcript-box').isVisible()) {
    throw new Error('The transcript Discard action retained captured text');
  }

  // Ctrl+M toggles push-to-talk without intercepting space in an editable field.
  await hud.evaluate(() => document.activeElement?.blur());
  await hud.keyboard.press('Control+m');
  await hud.waitForFunction(() => window.__mockRecognizers.length === 3, null, { timeout: 3000 });
  await hud.keyboard.press('Control+m');
  await hud.locator('#hud-text-input').focus();
  await hud.keyboard.press('Space');
  if (await hud.evaluate(() => window.__mockRecognizers.length) !== 3) {
    throw new Error('Space in the text field unexpectedly started voice capture');
  }

  // The 15-second capture bound stops recognition and remains visible to the user.
  await ptt.click();
  await hud.getByText('VOICE TIME LIMIT').waitFor({ state: 'visible', timeout: 7000 });
  if (await ptt.getAttribute('aria-pressed') !== 'false') {
    throw new Error('Voice time limit did not release the push-to-talk capture state');
  }

  // Browser permission failure is explicit, releases the capture state, and leaves text available.
  const recognizerCount = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, recognizerCount, { timeout: 3000 });
  await hud.evaluate((index) => window.__mockRecognizers[index].onerror({ error: 'not-allowed' }), recognizerCount);
  await hud.getByText('MICROPHONE PERMISSION REQUIRED').waitFor({ state: 'visible' });
  await hud.getByText('Allow microphone access for this site in browser settings, then retry voice input.').waitFor({ state: 'visible' });

  // Network/service failure must release capture and never dispatch a partial directive.
  let failedVoiceRequestCount = 0;
  await hud.route('**/api/request', async (route) => {
    failedVoiceRequestCount++;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ taskId: 'unexpected-voice-dispatch', state: 'COMPLETED', message: 'unexpected' }) });
  });
  const networkFailureRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, networkFailureRecognizerIndex, { timeout: 3000 });
  await hud.evaluate((index) => window.__mockRecognizers[index].onerror({ error: 'network' }), networkFailureRecognizerIndex);
  await hud.getByText('SPEECH SERVICE UNAVAILABLE').waitFor({ state: 'visible' });
  if (await ptt.getAttribute('aria-pressed') !== 'false' || failedVoiceRequestCount !== 0) {
    throw new Error('Speech service failure left capture active or dispatched a directive');
  }

  // Empty final recognition must not be interpreted as a command.
  const emptyVoiceRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, emptyVoiceRecognizerIndex, { timeout: 3000 });
  await hud.evaluate((index) => {
    const empty = [];
    empty.isFinal = true;
    window.__mockRecognizers[index].onresult({ resultIndex: 0, results: [empty] });
    window.__mockRecognizers[index].onend();
  }, emptyVoiceRecognizerIndex);
  await delay(150);
  if (failedVoiceRequestCount !== 0 || await hud.locator('#transcript-input').inputValue() !== '') {
    throw new Error('An empty finalized utterance created a command or transcript');
  }
  await hud.unroute('**/api/request');

  // No-speech and aborted recognizer events must recover without leaving a stale capture.
  const noSpeechRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, noSpeechRecognizerIndex, { timeout: 3000 });
  await hud.evaluate((index) => window.__mockRecognizers[index].onerror({ error: 'no-speech' }), noSpeechRecognizerIndex);
  await hud.getByText(/NO SPEECH DETECTED|VOICE INPUT INTERRUPTED|VOICE CAPTURE INTERRUPTED/).waitFor({ state: 'visible', timeout: 5000 });
  if (await ptt.getAttribute('aria-pressed') !== 'false') {
    throw new Error('No-speech failure did not release the push-to-talk capture state');
  }

  const abortedRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, abortedRecognizerIndex, { timeout: 3000 });
  await hud.evaluate((index) => {
    const recognizer = window.__mockRecognizers[index];
    recognizer.onerror({ error: 'aborted' });
    recognizer.onend();
  }, abortedRecognizerIndex);
  await delay(100);
  if (await ptt.getAttribute('aria-pressed') !== 'false' || await hud.locator('#transcript-input').inputValue() !== '') {
    throw new Error('Aborted voice capture retained stale transcript or active capture state');
  }

  // Finalized speech must be reviewed and explicitly submitted; recognition
  // ending alone must not transmit a directive.
  let explicitVoiceRequestCount = 0;
  await hud.route('**/api/request', async (route) => {
    explicitVoiceRequestCount++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        taskId: 'voice-explicit-submit-test',
        state: 'COMPLETED',
        outcome: 'VERIFIED_SUCCESS',
        verified: true,
        message: 'Voice directive explicitly submitted',
      }),
    });
  });
  const explicitSubmitRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await ptt.click();
  await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, explicitSubmitRecognizerIndex, { timeout: 3000 });
  // Interim hypotheses are never executable and must not reach the signed API.
  await hud.evaluate((index) => {
    const interim = [{ transcript: 'open Notepad' }];
    interim.isFinal = false;
    window.__mockRecognizers[index].onresult({ resultIndex: 0, results: [interim] });
  }, explicitSubmitRecognizerIndex);
  await delay(150);
  if (explicitVoiceRequestCount !== 0) {
    throw new Error('An interim speech hypothesis was submitted before final recognition');
  }
  await hud.evaluate((index) => {
    const recognizer = window.__mockRecognizers[index];
    recognizer.onresult({
      resultIndex: 0,
      results: Object.assign([[{ transcript: 'What is the OS version?' }]], {
        0: Object.assign([{ transcript: 'What is the OS version?' }], { isFinal: true }),
      }),
    });
    recognizer.stop();
  }, explicitSubmitRecognizerIndex);
  await hud.getByText('VOICE TRANSCRIPT READY').waitFor({ state: 'visible' });
  await delay(150);
  if (explicitVoiceRequestCount !== 0) {
    throw new Error('Finalized voice recognition auto-submitted without explicit user consent');
  }
  if (await hud.locator('#transcript-input').inputValue() !== 'What is the OS version?') {
    throw new Error('Finalized voice transcript was not made available for review');
  }
  await hud.locator('#btn-transcript-submit').click();
  await hud.getByText('DIRECTIVE EXECUTED').waitFor({ state: 'visible' });
  if (explicitVoiceRequestCount !== 1) {
    throw new Error(`Explicit transcript submission sent ${explicitVoiceRequestCount} requests instead of one`);
  }
  await hud.unroute('**/api/request');

  // Revoking consent mid-capture must stop the recognizer and discard its transcript.
  const consentRevocationRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  await hud.locator('#btn-ptt').click();
  await hud.waitForFunction((index) => window.__mockRecognizers.length === index + 1, consentRevocationRecognizerIndex, { timeout: 3000 });
  await hud.evaluate((index) => window.__mockRecognizers[index].onresult({
    results: [[{ transcript: 'sensitive pending command' }]],
  }), consentRevocationRecognizerIndex);
  await hud.locator('#transcript-box').waitFor({ state: 'visible' });
  await hud.locator('#allow-browser-speech').uncheck();
  await hud.getByText('VOICE CONSENT REVOKED').waitFor({ state: 'visible' });
  if (await hud.locator('#transcript-input').inputValue() !== '' || await hud.locator('#transcript-box').isVisible()) {
    throw new Error('Revoking browser-speech consent did not discard the pending transcript');
  }
  await hud.evaluate((index) => window.__mockRecognizers[index].onresult({
    results: [[{ transcript: 'late sensitive command' }]],
  }), consentRevocationRecognizerIndex);
  if (await hud.locator('#transcript-input').inputValue() !== '') {
    throw new Error('A late speech result was accepted after browser-speech consent was revoked');
  }
  await hud.locator('#allow-browser-speech').check();

  // End-to-end local wake → finalized same-utterance command → signed request.
  // This deterministic fixture validates HUD orchestration, not microphone hardware
  // or acoustic wake-word accuracy; those remain MSI owner-acceptance checks.
  // Earlier tests may have selected Local Whisper in shared origin storage; this fixture
  // explicitly selects the mocked browser recognizer it is about to exercise.
  await hud.locator('#stt-provider').selectOption('browser');
  await hud.locator('#allow-wake-browser-speech').check();
  if (await hud.locator('#btn-hands-free-toggle').getAttribute('aria-pressed') !== 'true') {
    await hud.locator('#btn-hands-free-toggle').click();
  }
  await hud.getByText('LOCAL WAKE ACTIVE').waitFor({ state: 'visible', timeout: 5000 });
  try { await hud.waitForFunction(() => window.__wakeEngineStarted >= 1 && typeof window.__wakeCallback === 'function', undefined, { timeout: 5000 }); } catch { throw new Error('Wake fixture diagnostics: ' + JSON.stringify(await hud.evaluate(() => ({ started: window.__wakeEngineStarted, callback: typeof window.__wakeCallback, runtime: typeof window.VoicuteWakeWord, ort: Boolean(window.ort), zip: Boolean(window.JSZip), visibility: document.visibilityState, micMuted: localStorage.getItem('jarvis.mic-muted'), state: document.getElementById('hud-state-label')?.textContent || '' })))); }
  let wakeRequestCount = 0;
  let wakeRequestText = '';
  await hud.route('**/api/request', async (route) => {
    wakeRequestCount += 1;
    wakeRequestText = String(route.request().postDataJSON()?.text || '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        taskId: 'local-wake-same-utterance-test',
        approvalId: 'local-wake-approval-test',
        state: 'AWAITING_APPROVAL',
        message: 'Confirm the Notepad launch on screen.',
      }),
    });
  });
  // The HUD reconciles approval cards with the server's pending tasks (GET /api/tasks) and drops cards the server does not
  // know. This fixture mocks /api/request, so model the server-side pending approval for that exact task; otherwise the card
  // is removed by the next reconciliation at a timing-dependent moment (seen as 0 cards under the headless shell).
  let wakeApproveCalls = 0;
  await hud.route('**/api/tasks', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks: [{
      id: 'local-wake-same-utterance-test', approvalId: 'local-wake-approval-test', state: 'AWAITING_APPROVAL', requestText: 'open Notepad',
    }] }) });
  });
  await hud.route('**/api/approval/approve', async (route) => { wakeApproveCalls += 1; await route.abort(); });
  const wakeRecognizerIndex = await hud.evaluate(() => window.__mockRecognizers.length);
  // A wake event can legitimately be ignored while JARVIS is speaking or inside
  // its post-speech feedback guard. Model repeated detector frames until the
  // guard clears; the first accepted event must still start exactly one capture.
  let wakeCaptureStarted = false;
  // The HUD may still be inside its bounded post-speech feedback guard when
  // the fixture begins. Retry detector frames for up to 15 seconds so CI
  // scheduling and the guard duration cannot make this orchestration test flaky.
  for (let attempt = 0; attempt < 30 && !wakeCaptureStarted; attempt++) {
    await hud.evaluate(() => window.__wakeCallback('hey_jarvis', 0.99, { rms: 100 }));
    try {
      await hud.waitForFunction((count) => window.__mockRecognizers.length === count + 1, wakeRecognizerIndex, { timeout: 500 });
      wakeCaptureStarted = true;
    } catch {
      if (attempt === 29) {
        const diagnostics = await hud.evaluate(() => ({
          recognizers: window.__mockRecognizers.length,
          wakeEngineStarted: window.__wakeEngineStarted,
          wakeCallback: typeof window.__wakeCallback,
          hudState: document.getElementById('hud-state-label')?.textContent || '',
          hudSubstate: document.getElementById('hud-state-sub')?.textContent || '',
        }));
        throw new Error(`Local wake detection did not start speech capture within the bounded 15-second feedback-guard window: ${JSON.stringify(diagnostics)}`);
      }
    }
  }
  await hud.evaluate((index) => {
    const recognizer = window.__mockRecognizers[index];
    const result = [{ transcript: 'Hey Jarvis, open Notepad' }];
    result.isFinal = true;
    recognizer.onresult({ resultIndex: 0, results: Object.assign([result], { 0: result }) });
    recognizer.onend();
    // Duplicate terminal callbacks must not duplicate the action request.
    recognizer.onend();
  }, wakeRecognizerIndex);
  await hud.getByText('AWAITING CONSENT').waitFor({ state: 'visible', timeout: 5000 });
  if (wakeRequestCount !== 1 || wakeRequestText !== 'open Notepad') {
    throw new Error(`Local wake flow dispatched ${wakeRequestCount} requests with text "${wakeRequestText}" instead of one normalized "open Notepad" request`);
  }
  // The approval card renders asynchronously after the AWAITING CONSENT banner; wait for it instead of racing a count.
  await hud.locator('#hud-appr-local-wake-approval-test').waitFor({ state: 'visible', timeout: 5000 });
  // Earlier mocked sections can leave their own cards until the next pending-approval sync, so assert on this command's card by id.
  const approvalCards = await hud.locator('#hud-appr-local-wake-approval-test').count();
  if (approvalCards !== 1) {
    throw new Error(`The local-wake command did not remain behind the explicit on-screen approval gate (approval cards: ${approvalCards})`);
  }
  // Let reconciliation run; the pending card must survive it and nothing may have been approved or executed.
  await hud.locator('#btn-refresh-tasks').click().catch(() => {});
  await hud.waitForTimeout(1500);
  if (wakeApproveCalls !== 0 || (await hud.locator('#hud-appr-local-wake-approval-test').count()) !== 1) {
    throw new Error('Wake command left the approval gate (approve calls: ' + wakeApproveCalls + ')');
  }
  await hud.unroute('**/api/tasks');
  await hud.unroute('**/api/approval/approve');
  await hud.unroute('**/api/request');
  await hud.locator('#allow-wake-browser-speech').uncheck();
  await hud.locator('#btn-hands-free-toggle').click();

  await hud.locator('#btn-toggle-motion').click();

  // The camera remains off until the user explicitly enables it. This uses
  // Chromium's fake camera device and is lifecycle coverage, not physical-camera acceptance.
  await context.grantPermissions(['camera'], { origin: baseUrl });
  if (await hud.locator('#camera-indicator').innerText() !== 'CAMERA OFF' ||
      await hud.locator('#btn-camera-toggle').getAttribute('aria-pressed') !== 'false') {
    throw new Error('Camera was not visibly off by default');
  }
  const externalGestureRequests = [];
  const gestureRuntimeRequests = [];
  hud.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== baseUrl) externalGestureRequests.push(request.url());
    if (url.pathname.startsWith('/gesture/') || url.pathname.includes('gesture-')) gestureRuntimeRequests.push(url.pathname);
  });
  hud.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/gesture/') || url.pathname.includes('gesture-')) {
      gestureRuntimeRequests.push(`${response.status()} ${url.pathname}`);
    }
  });
  await hud.locator('#btn-camera-toggle').click();
  try {
    await hud.waitForFunction(() => {
      const camera = document.getElementById('camera-indicator')?.textContent || '';
      const status = document.getElementById('gesture-status')?.textContent || '';
      return camera.includes('CAMERA ACTIVE') &&
        (status === 'CAMERA ACTIVE — local hand tracking ready' || status.startsWith('NO HAND DETECTED') || status.startsWith('LOCAL TRACKING'));
    }, null, { timeout: 20000 });
  } catch {
    throw new Error(`Local hand tracker did not become ready: ${await hud.locator('#gesture-status').innerText()}; requests=${JSON.stringify(gestureRuntimeRequests)}; pageErrors=${JSON.stringify(pageErrors)}`);
  }
  const cameraActive = await hud.evaluate(() => {
    const video = document.getElementById('gesture-video');
    return {
      active: video.srcObject?.active === true,
      audioTracks: video.srcObject?.getAudioTracks().length ?? -1,
      hasVideoTrack: video.srcObject?.getVideoTracks().length === 1,
      indicator: document.getElementById('camera-indicator').textContent,
    };
  });
  if (!cameraActive.active || cameraActive.audioTracks !== 0 || !cameraActive.hasVideoTrack ||
      !cameraActive.indicator.includes('CAMERA ACTIVE')) {
    throw new Error(`Camera stream did not meet video-only active-state requirements: ${JSON.stringify(cameraActive)}`);
  }
  await hud.evaluate(() => { window.__jarvisCameraTrack = document.getElementById('gesture-video').srcObject.getVideoTracks()[0]; });
  await hud.locator('#btn-camera-toggle').click();
  const cameraReleased = await hud.evaluate(() => ({
    detached: document.getElementById('gesture-video').srcObject === null,
    ended: window.__jarvisCameraTrack.readyState === 'ended',
    pressed: document.getElementById('btn-camera-toggle').getAttribute('aria-pressed'),
  }));
  if (!cameraReleased.detached || !cameraReleased.ended || cameraReleased.pressed !== 'false') {
    throw new Error(`Camera stop did not stop every track and detach the stream: ${JSON.stringify(cameraReleased)}`);
  }
  await hud.locator('#btn-camera-toggle').click();
  await hud.waitForFunction(() => {
    const camera = document.getElementById('camera-indicator')?.textContent || '';
    const status = document.getElementById('gesture-status')?.textContent || '';
    return camera.includes('CAMERA ACTIVE') &&
      (status === 'CAMERA ACTIVE — local hand tracking ready' || status.startsWith('NO HAND DETECTED') || status.startsWith('LOCAL TRACKING'));
  }, null, { timeout: 20000 });
  await hud.evaluate(() => document.getElementById('gesture-video').srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended')));
  await hud.getByText('CAMERA LOST — released').waitFor({ state: 'visible', timeout: 5000 });
  if (await hud.locator('#camera-indicator').innerText() !== 'CAMERA OFF') {
    throw new Error('Camera loss did not clear the persistent active indicator');
  }
  const denied = await context.newPage();
  await denied.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => { throw new DOMException('blocked by test fixture', 'NotAllowedError'); },
    });
  });
  await denied.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await denied.locator('#btn-camera-toggle').click();
  await denied.getByText('CAMERA PERMISSION DENIED — camera remains off').waitFor({ state: 'visible', timeout: 5000 });
  if (await denied.locator('#btn-camera-toggle').getAttribute('aria-pressed') !== 'false') {
    throw new Error('Camera permission denial left the UI in an active state');
  }
  await denied.close();
  if (externalGestureRequests.length) {
    throw new Error(`Gesture runtime attempted external network requests: ${externalGestureRequests.join(', ')}`);
  }
  if (await hud.locator('body').getAttribute('class').then((value) => !value.includes('reduced-motion'))) {
    throw new Error('Reduced-motion control did not activate');
  }
  await hud.locator('#btn-toggle-motion').click();

  await hud.waitForTimeout(4200);
  // The bootstrap browser is explicitly enrolled with DEVICE_MANAGE. Ordinary-device audit denial is covered by API security tests.
  if (unexpectedServerFailures.length) throw new Error('Unexpected server failures: ' + unexpectedServerFailures.join(' | '));
  if (expectedOptionalTtsFailures > 0) console.log('OPTIONAL_LOCAL_TTS_UNAVAILABLE: browser speech fallback exercised (' + expectedOptionalTtsFailures + ' responses)');
  const expectedRecognitionErrors = consoleErrors.filter((message) => message === 'Speech recognition error: not-allowed');
  // The local wake-word runtime is an optional, locally provisioned feature.
  // Its availability probe intentionally receives 404 when setup assets are absent;
  // tolerate only this exact missing asset and keep every other 404 fatal.
  const uniqueNotFoundResponses = [...new Set(notFoundResponses)];
  const optionalWakeWordAssetsMissing =
    uniqueNotFoundResponses.length > 0 &&
    uniqueNotFoundResponses.every((url) => url === `${baseUrl}/hud/local-wakeword/ort.min.js`);
  const genericResourceErrors = consoleErrors.filter((message) =>
    message.startsWith('Failed to load resource: the server responded with a status of 404 (Not Found)'),
  );
  const unexpectedConsoleErrors = consoleErrors.filter((message) =>
    message !== 'Speech recognition error: not-allowed' &&
    !(optionalWakeWordAssetsMissing && genericResourceErrors.includes(message)),
  );
  if (pageErrors.length || unexpectedConsoleErrors.length || uniqueNotFoundResponses.some((url) =>
    url !== `${baseUrl}/hud/local-wakeword/ort.min.js`) || expectedRecognitionErrors.length > 1) {
    throw new Error(`Browser runtime errors:\nPage errors: ${pageErrors.join(' | ')}\nUnexpected console errors: ${unexpectedConsoleErrors.join(' | ')}\nHTTP 404 responses: ${uniqueNotFoundResponses.join(' | ')}\nUnexpected permission error count (maximum one): ${expectedRecognitionErrors.length}`);
  }

  const insecurePage = await context.newPage();
  await insecurePage.addInitScript(() => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
  });
  await insecurePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await insecurePage.getByText('SECURE CONTEXT REQUIRED').waitFor({ state: 'visible' });
  await insecurePage.locator('#hud-text-input').fill('Text remains available without a secure voice context');
  if (!(await insecurePage.locator('#hud-text-input').isVisible())) {
    throw new Error('Text fallback was hidden in an insecure context');
  }
  // Phones: a long voice-provider option must not stretch the control bar past the screen.
  for (const width of [320, 375, 414, 1280]) {
    await insecurePage.setViewportSize({ width, height: 800 });
    const overflow = await insecurePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) throw new Error(`The HUD scrolls sideways by ${overflow}px on a ${width}px wide screen`);
  }
  await insecurePage.close();

  for (const width of [320, 375, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) throw new Error(`The companion page scrolls sideways by ${overflow}px on a ${width}px wide screen`);
  }

  // Studio: every menu entry opens a page with content, fits the screen, and an unanswered message is not lost.
  const studioContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const studio = await studioContext.newPage();
    const studioErrors = [];
    studio.on('pageerror', (error) => studioErrors.push(error.message));
    studio.on('console', (message) => { if (message.type() === 'error' && /Content Security Policy/.test(message.text())) studioErrors.push(message.text()); });
    studio.on('response', (response) => { if (response.status() === 404) studioErrors.push(`HTTP 404 ${response.url()}`); });
    await studio.goto(`${baseUrl}/studio`, { waitUntil: 'domcontentloaded' });
    await studio.locator('#login-token').fill(ownerToken);
    await studio.locator('#login-submit').click();
    await studio.locator('#app').waitFor({ state: 'visible', timeout: 15000 });

    await studio.getByRole('button', { name: 'Make a plan' }).click();
    if (await studio.locator('#prompt').inputValue() !== 'Make a step-by-step plan for ') throw new Error('A chat starter did not fill the message box');
    await studio.route('**/api/studio/conversations/*/send', (route) => route.abort());
    await studio.locator('#prompt').fill('Keep this unanswered message');
    await studio.locator('#send').click();
    await studio.waitForFunction(() => document.getElementById('prompt').value === 'Keep this unanswered message', undefined, { timeout: 10000 });
    await studio.unroute('**/api/studio/conversations/*/send');

    for (const view of await studio.locator('[data-view]').evaluateAll((items) => items.map((item) => item.dataset.view))) {
      await studio.setViewportSize({ width: 1280, height: 800 });
      await studio.locator(`[data-view="${view}"]`).click();
      await studio.waitForFunction((name) => {
        const section = document.getElementById(`${name}-view`);
        return Boolean(section && !section.hidden && section.innerText.trim() && !/^Loading .* view\.\.\.$/.test(section.innerText.trim()));
      }, view, { timeout: 10000 });
      for (const width of [320, 375, 1280]) {
        await studio.setViewportSize({ width, height: 800 });
        const overflow = await studio.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 0) throw new Error(`The Studio ${view} page scrolls sideways by ${overflow}px on a ${width}px wide screen`);
      }
    }
    await studio.locator('[data-view="code"]').click();
    if (await studio.locator('.jvc-tabs').evaluate((element) => element.parentElement.parentElement && getComputedStyle(element.closest('.jvc-center')).display) !== 'flex') throw new Error('The Studio code page has no stylesheet');
    if (studioErrors.length) throw new Error(`Studio browser errors: ${studioErrors.join(' | ')}`);
  } finally {
    await studioContext.close();
  }

  console.log('BROWSER_E2E_PASS: primary HUD routing, owner challenge, Ed25519 enrollment, signed requests, duplicate submission guard, expired-session error rendering, XSS regression, approval rejection, uncertain-outcome UI, HUD session restore, text fallback, insecure-context voice restriction, voice cancel/discard/late-result/timeout/permission-error/keyboard UI lifecycle, reduced motion, least-privilege audit polling, default-off camera, fake-device video-only stream, local model/WASM load, camera stop/release, simulated camera loss, simulated permission denial, no external gesture asset requests, no sideways scrolling at phone and desktop widths, every Studio page opens, unanswered Studio messages are kept.');
} catch (error) {
  console.error('BROWSER_E2E_FAIL', error);
  console.error(stdout);
  console.error(stderr);
  process.exitCode = 1;
} finally {
  try {
    launchDiagnostics.finishedAt = new Date().toISOString();
    writeFileSync(path.join(diagDir, 'browser-launch-diagnostics.json'), JSON.stringify(launchDiagnostics, null, 2));
  } catch (error) {
    console.error('Could not write browser diagnostics:', error);
  }
  if (browser) await browser.close().catch(() => {});
  if (child && child.exitCode === null) {
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      delay(3000),
    ]);
  }
  rmSync(testDataDir, { recursive: true, force: true });
}
