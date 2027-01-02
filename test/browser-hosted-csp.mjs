// The companion and the voice HUD as Vercel serves them: the real files at the hosted address, with the rewrites and exactly the
// headers of src/companion/vercel.json, in a real browser. The hosted copy has no server, so /api answers 404 there and here.
// Like browser-smoke.mjs this is a required gate: no browser means failure. Nothing external is contacted.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const SITE = 'https://jarvis-companion-topaz.vercel.app';
const FILES = 'src/companion';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const vercel = JSON.parse(readFileSync(path.join(FILES, 'vercel.json'), 'utf8'));
const hostedHeaders = Object.fromEntries(vercel.headers[0].headers.map(({ key, value }) => [key.toLowerCase(), value]));
const POLICY = hostedHeaders['content-security-policy'];

function hostedFile(pathname) {
  const isFile = (name) => existsSync(path.join(FILES, name)) && statSync(path.join(FILES, name)).isFile();
  if (pathname === '/') return 'index.html';
  if (isFile(pathname)) return pathname;
  for (const { source, destination } of vercel.rewrites) {
    const match = new RegExp(`^${source.replace(':file', '([^/]+)')}$`).exec(pathname);
    if (match) return isFile(destination.replace(':file', match[1])) ? destination.replace(':file', match[1]) : undefined;
  }
  return undefined;
}

/** The hand-tracking files at the addresses the JARVIS server gives them. The hosted copy does not have them (404 there). */
function trackingFile(pathname) {
  const name = pathname.startsWith('/gesture/') ? pathname.slice('/gesture/'.length) : undefined;
  if (!name || name.includes('..')) return undefined;
  return [`${FILES}/${name}`, `${FILES}/models/${name}`, `node_modules/@mediapipe/tasks-vision/${name}`].find((candidate) => existsSync(candidate));
}

async function launch() {
  const args = ['--disable-gpu', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  const executablePath = process.env.BROWSER_PATH || process.env.EDGE_PATH;
  const errors = [];
  for (const options of [...(executablePath ? [{ executablePath }] : []), {}, { channel: 'msedge' }, { channel: 'chrome' }]) {
    try { return await chromium.launch({ headless: true, args, ...options }); } catch (error) { errors.push(String(error.message).split('\n')[0]); }
  }
  throw new Error(`No browser could be launched:\n${errors.join('\n')}`);
}

async function open(browser, pathname, { policy = POLICY, tracking = false } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const violations = [];
  const missing = [];
  await page.exposeBinding('reportViolation', (_source, text) => violations.push(text));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (event) => window.reportViolation(`${event.effectiveDirective} ${event.blockedURI}`)));
  await context.route(`${SITE}/**`, (route) => {
    const url = new URL(route.request().url());
    const headers = { ...hostedHeaders, 'content-security-policy': policy };
    const hosted = hostedFile(url.pathname);
    const file = hosted ? path.join(FILES, hosted) : tracking ? trackingFile(url.pathname) : undefined;
    if (!file) { missing.push(url.pathname); return route.fulfill({ status: 404, headers, body: '' }); }
    return route.fulfill({ headers: { ...headers, 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }, body: readFileSync(file) });
  });
  await page.goto(SITE + pathname, { waitUntil: 'load' });
  return { context, page, violations, missing };
}

/** What the scripts do with generated content once a laptop is linked: QR pictures, spoken answers, hand tracking (WebAssembly). */
const useGeneratedContent = (page) => page.evaluate(async () => {
  const settled = (target, ok) => new Promise((resolve) => { target.addEventListener(ok, () => resolve('ok'), { once: true }); target.addEventListener('error', () => resolve('blocked'), { once: true }); });
  const image = new Image();
  const picture = settled(image, 'load');
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  // A tenth of a second of silence: 16-bit mono WAV at 8 kHz.
  const wav = new DataView(new ArrayBuffer(44 + 1600));
  [...'RIFF'].forEach((c, i) => wav.setUint8(i, c.charCodeAt(0))); wav.setUint32(4, 36 + 1600, true);
  [...'WAVEfmt '].forEach((c, i) => wav.setUint8(8 + i, c.charCodeAt(0))); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
  wav.setUint32(24, 8000, true); wav.setUint32(28, 16000, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  [...'data'].forEach((c, i) => wav.setUint8(36 + i, c.charCodeAt(0))); wav.setUint32(40, 1600, true);
  const audio = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })));
  const sound = settled(audio, 'canplaythrough');
  const wasm = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(() => 'ok', () => 'blocked');
  return { picture: await picture, sound: await sound, wasm };
});

const browser = await launch();
try {
  for (const pathname of ['/', '/companion', '/companion/index.html', '/hud', '/hud/index.html']) {
    const { context, page, violations, missing } = await open(browser, pathname);
    await page.waitForFunction(() => document.querySelector('.app-container, .btn-arc-ptt'));
    assert.deepEqual(await useGeneratedContent(page), { picture: 'ok', sound: 'ok', wasm: 'ok' }, pathname);
    await page.waitForTimeout(1000); // the pages poll the (absent) server
    assert.deepEqual(violations, [], `${pathname}: content security policy violations`);
    assert.deepEqual(missing.filter((name) => !/^\/(api|gesture)\//.test(name) && name !== '/favicon.ico' && name !== '/hud/local-wakeword/status'), [], `${pathname}: files the page asks for`);
    await context.close();
    console.log(`HOSTED_CSP_OK: ${pathname}`);
  }

  // Camera on, with the tracking files in place: the worker, the library and its WebAssembly run under the hosted policy too.
  {
    const { context, page, violations } = await open(browser, '/hud', { tracking: true });
    await page.locator('#btn-camera-toggle').click();
    await page.waitForFunction(() => /hand tracking ready|LOCAL TRACKING|NO HAND DETECTED|MULTIPLE HANDS/.test(document.getElementById('gesture-status').textContent), undefined, { timeout: 60_000 });

    assert.deepEqual(violations, [], 'hand tracking: content security policy violations');
    await context.close();
    console.log('HOSTED_CSP_OK: camera and local hand tracking');
  }

  // The check itself: a policy that lacks something the pages need must be noticed.
  for (const [directive, source, blocked] of [
    ['script-src', "'self'", 'script-src-elem'], ['script-src', "'wasm-unsafe-eval'", 'script-src wasm-eval'], ['style-src', "'self'", 'style-src-elem'],
    ['img-src', 'data:', 'img-src data'], ['media-src', 'blob:', 'media-src blob'], ['connect-src', "'self'", 'connect-src'], ['worker-src', "'self'", 'worker-src'],
  ]) {
    const original = new RegExp(`${directive} [^;]*`).exec(POLICY)[0];
    const less = POLICY.replace(original, original.replace(` ${source}`, '') === directive ? `${directive} 'none'` : original.replace(` ${source}`, ''));
    assert.notEqual(less, POLICY);
    const { context, page, violations } = await open(browser, '/hud', { policy: less, tracking: true });
    await useGeneratedContent(page);
    if (directive === 'worker-src') await page.locator('#btn-camera-toggle').click();
    for (let i = 0; i < 50 && !violations.some((v) => v.startsWith(blocked)); i++) await page.waitForTimeout(100);
    assert.ok(violations.some((v) => v.startsWith(blocked)), `${directive} without ${source}: ${violations.join(', ') || 'no violation'}`);
    await context.close();
  }
  console.log('HOSTED_CSP_OK: every missing permission is noticed');
} finally {
  await browser.close();
}
