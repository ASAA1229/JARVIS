#!/usr/bin/env node
// Starts and watches the local JARVIS core for the Windows desktop Companion (and for a terminal).
//
// The Companion window only shows http://127.0.0.1:<PORT>/. If nothing answers there it used to show
// "JARVIS is not answering ... ERR_CONNECTION_REFUSED" and ask the owner to run `npm start` by hand. This module
// is what the Companion (and `npm run start:supervised`) uses instead:
//   1. probe GET /api/status: a JARVIS that already answers is reused, never started twice;
//   2. if the port is held by another program, say which one (PID and name) instead of starting;
//   3. otherwise start the core (`node --import tsx src/index.ts`, no npm/cmd wrapper, so the PID we hold is the
//      server itself), wait until /api/status answers, with a timeout;
//   4. a start that fails is retried a bounded number of times, then reported with the log path and last lines;
//   5. stop() ends only the process this supervisor started: first a graceful IPC request, then the process tree.
//
// Plain JavaScript (no tsx) so the Electron shell can import it straight from the JARVIS folder.
//
//   node scripts/core-supervisor.mjs           start (or reuse) JARVIS and keep it running; Ctrl+C stops what it started
//   node scripts/core-supervisor.mjs --check   only report whether JARVIS answers and who owns the port (exit 0 = up)
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 3000,
  readyTimeoutMs: 90_000,
  probeIntervalMs: 500,
  probeTimeoutMs: 2_000,
  maxStartAttempts: 3,
  restartDelayMs: 2_000,
  maxCrashRestarts: 2,
  stopTimeoutMs: 12_000,
  tailLines: 40,
});

export const SHUTDOWN_MESSAGE = 'jarvis:shutdown';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The core prints a few one-time secrets to its console for the owner at the keyboard (for example the Studio setup
 * code). Console output is also written to the log file and shown on the Companion's offline page, so anything that
 * looks like a credential is masked first: values after code/token/key/secret/password labels, URLs with
 * credentials or secret query parameters, and long opaque strings.
 */
export function redactSecrets(line) {
  return line
    .replace(/\b(code|token|key|secret|password|passphrase|pin)\b(\s*[:=]\s*)(\S+)/gi, (_m, label, sep) => `${label}${sep}[redacted]`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/([?&#](?:token|key|code|secret|sig|signature|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');
}

/** Reads PORT from a dotenv file without loading anything else from it (the file also holds secrets). */
export function readPortFromEnvFile(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
  const match = /^[ \t]*PORT[ \t]*=[ \t]*["']?(\d{1,5})["']?[ \t]*(?:#.*)?$/m.exec(text);
  if (!match) return undefined;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * What answers on the JARVIS URL.
 *   jarvis      - JARVIS' public /api/status answered (ONLINE or DEGRADED)
 *   down        - connection refused: nothing listens there
 *   foreign     - something answered, but it is not JARVIS
 *   unresponsive - the connection was accepted (or hung) but no answer came in time
 */
export async function probeJarvis(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULTS.probeTimeoutMs } = {}) {
  const url = new URL('/api/status', baseUrl);
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (res.ok && body && (body.status === 'ONLINE' || body.status === 'DEGRADED') && body.checks && typeof body.checks === 'object') {
      return { state: 'jarvis', status: body.status };
    }
    return { state: 'foreign', detail: `HTTP ${res.status} without a JARVIS status body` };
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (code === 'ECONNREFUSED') return { state: 'down', detail: 'connection refused' };
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return { state: 'unresponsive', detail: `no answer within ${timeoutMs} ms` };
    if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return { state: 'unresponsive', detail: `connection reset (${code})` };
    return { state: 'down', detail: code ? String(code) : String(error?.message ?? error) };
  }
}

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout)));
});

/** Parses `netstat -ano -p TCP` output: the PID listening on the port, if any. */
export function parseNetstatListener(text, port) {
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP/i.test(cols[0]) || !/^LISTEN/i.test(cols[3])) continue;
    if (cols[1].endsWith(`:${port}`)) {
      const pid = Number(cols[4]);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    }
  }
  return undefined;
}

/** Parses one `tasklist /FO CSV /NH` row: the image name. */
export function parseTasklistName(text) {
  const match = /^"([^"]+)","(\d+)"/m.exec(text.trim());
  return match ? match[1] : undefined;
}

/** Which process listens on the TCP port (Windows: netstat + tasklist; elsewhere: lsof if present). */
export async function findPortOwner(port, { runImpl = run, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const pid = parseNetstatListener(await runImpl('netstat', ['-ano', '-p', 'TCP']), port);
    if (!pid) return undefined;
    const name = parseTasklistName(await runImpl('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']));
    return { pid, name: name ?? 'unknown process' };
  }
  const out = await runImpl('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc']);
  const pid = Number(/^p(\d+)/m.exec(out)?.[1]);
  if (!pid) return undefined;
  return { pid, name: /^c(.+)$/m.exec(out)?.[1] ?? 'unknown process' };
}

/** Ends a process and everything it started (the core may run PowerShell helpers). */
export async function killTree(pid, { runImpl = run, platform = process.platform } = {}) {
  if (platform === 'win32') {
    await runImpl('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

/**
 * Keeps one local JARVIS core available. Events: 'state' (state, diagnostics), 'log' (line).
 * States: idle, checking, starting, ready (started by us), external (already running, reused), failed, stopping, stopped.
 */
export class CoreSupervisor extends EventEmitter {
  constructor(options) {
    super();
    const o = { ...DEFAULTS, ...options };
    if (!o.projectDir) throw new Error('projectDir is required');
    this.projectDir = path.resolve(o.projectDir);
    this.port = o.port ?? readPortFromEnvFile(path.join(this.projectDir, '.env')) ?? DEFAULTS.port;
    if (!Number.isSafeInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error(`Invalid JARVIS port: ${o.port}`);
    this.host = o.host;
    this.baseUrl = `http://${this.host}:${this.port}/`;
    this.options = o;
    this.logFile = o.logFile;
    this.spawnImpl = o.spawnImpl ?? nodeSpawn;
    this.probeImpl = o.probeImpl ?? ((url) => probeJarvis(url, { timeoutMs: o.probeTimeoutMs }));
    this.portOwnerImpl = o.portOwnerImpl ?? ((port) => findPortOwner(port));
    this.killTreeImpl = o.killTreeImpl ?? ((pid) => killTree(pid));
    this.sleepImpl = o.sleepImpl ?? sleep;
    this.now = o.now ?? Date.now;
    this.nodePath = o.nodePath ?? 'node';
    this.state = 'idle';
    this.child = undefined;
    this.lastError = undefined;
    this.portOwner = undefined;
    this.attempts = 0;
    this.crashRestarts = 0;
    this.tail = [];
    this.pending = undefined;
    this.stopping = false;
  }

  /** A plain snapshot for status pages: never contains environment values. */
  diagnostics() {
    return {
      state: this.state,
      url: this.baseUrl,
      port: this.port,
      projectDir: this.projectDir,
      ownedPid: this.child?.pid,
      attempts: this.attempts,
      lastError: this.lastError,
      portOwner: this.portOwner,
      logFile: this.logFile,
      lastLines: [...this.tail],
    };
  }

  setState(state) {
    this.state = state;
    this.emit('state', state, this.diagnostics());
  }

  log(line, { fromCore = false } = {}) {
    const text = redactSecrets(String(line).replace(/\s+$/, ''));
    if (!text) return;
    if (fromCore) {
      this.tail.push(text);
      if (this.tail.length > this.options.tailLines) this.tail.splice(0, this.tail.length - this.options.tailLines);
    }
    if (this.logFile) {
      try {
        mkdirSync(path.dirname(this.logFile), { recursive: true });
        appendFileSync(this.logFile, `${new Date(this.now()).toISOString()} ${fromCore ? '[core]' : '[supervisor]'} ${text}\n`);
      } catch { /* the log is best effort; the in-memory tail still works */ }
    }
    this.emit('log', text);
  }

  /** Make sure JARVIS answers. Concurrent calls (Retry clicked twice) share one attempt. */
  ensure() {
    this.pending ??= this.doEnsure().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  /** The Retry button: a fresh restart budget, then ensure(). */
  retry() {
    if (!this.pending) { this.attempts = 0; this.crashRestarts = 0; this.lastError = undefined; this.portOwner = undefined; }
    return this.ensure();
  }

  async doEnsure() {
    this.stopping = false;
    if (this.child && this.state === 'ready') {
      const probe = await this.probeImpl(this.baseUrl);
      if (probe.state === 'jarvis') return this.diagnostics();
    }
    this.setState('checking');
    const probe = await this.probeImpl(this.baseUrl);
    if (probe.state === 'jarvis') {
      if (!this.child) {
        this.log(`JARVIS already answers on ${this.baseUrl} (${probe.status}); reusing it, not starting another`);
        this.setState('external');
      } else {
        this.setState('ready');
      }
      return this.diagnostics();
    }
    if (probe.state === 'foreign' || probe.state === 'unresponsive') {
      const owner = await this.portOwnerImpl(this.port).catch(() => undefined);
      this.portOwner = owner;
      const who = owner ? `${owner.name} (PID ${owner.pid})` : 'another program';
      return this.fail('PORT_IN_USE', `Port ${this.port} is in use by ${who}, which is not answering as JARVIS (${probe.detail}). `
        + `Close that program, or set a free PORT in ${path.join(this.projectDir, '.env')} and rebuild the Companion.`);
    }
    if (!existsSync(path.join(this.projectDir, 'src', 'index.ts'))) {
      return this.fail('PROJECT_NOT_FOUND', `No JARVIS project at ${this.projectDir} (src/index.ts is missing).`);
    }
    if (!existsSync(path.join(this.projectDir, 'node_modules', 'tsx'))) {
      return this.fail('DEPENDENCIES_MISSING', `JARVIS dependencies are not installed: run "npm install" in ${this.projectDir}.`);
    }
    while (this.attempts < this.options.maxStartAttempts) {
      this.attempts += 1;
      this.setState('starting');
      const result = await this.startOnce();
      if (result.ok) {
        this.setState('ready');
        return this.diagnostics();
      }
      this.lastError = { code: result.code, message: result.message };
      this.log(`start attempt ${this.attempts}/${this.options.maxStartAttempts} failed: ${result.message}`);
      if (result.code === 'PORT_IN_USE') return this.fail(result.code, result.message);
      if (this.attempts < this.options.maxStartAttempts) await this.sleepImpl(this.options.restartDelayMs);
    }
    return this.fail(this.lastError?.code ?? 'START_FAILED',
      `JARVIS did not start after ${this.attempts} attempt(s): ${this.lastError?.message ?? 'unknown error'}`);
  }

  fail(code, message) {
    this.lastError = { code, message };
    this.log(message);
    this.setState('failed');
    return this.diagnostics();
  }

  spawnCore() {
    this.log(`starting JARVIS in ${this.projectDir} on ${this.baseUrl}`);
    const child = this.spawnImpl(this.nodePath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: this.projectDir,
      env: { ...process.env, ...this.options.env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    const onData = (chunk) => { for (const line of String(chunk).split(/\r?\n/)) this.log(line, { fromCore: true }); };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    return child;
  }

  /** One start: spawn, then wait for /api/status, for the child to exit, or for the timeout. */
  async startOnce() {
    let child;
    try {
      child = this.spawnCore();
    } catch (error) {
      return { ok: false, code: 'SPAWN_FAILED', message: `could not run ${this.nodePath}: ${error?.message ?? error}` };
    }
    this.child = child;
    let exited;
    const exitPromise = new Promise((resolve) => {
      child.once('error', (error) => { exited = { code: null, error }; resolve(); });
      child.once('exit', (code, signal) => { exited ??= { code, signal }; resolve(); });
    });
    child.once('exit', (code, signal) => this.onChildExit(child, code, signal));

    const deadline = this.now() + this.options.readyTimeoutMs;
    while (this.now() < deadline) {
      if (exited) break;
      const probe = await this.probeImpl(this.baseUrl);
      if (exited) break;
      if (probe.state === 'jarvis') {
        this.log(`JARVIS is ready on ${this.baseUrl} (PID ${child.pid})`);
        return { ok: true };
      }
      await Promise.race([this.sleepImpl(this.options.probeIntervalMs), exitPromise]);
    }
    if (exited) {
      this.child = undefined;
      const conflict = this.tail.findLast((line) => /EADDRINUSE/.test(line));
      if (conflict) {
        // The core also opens other listeners (Studio, LAN, gateway); name the port the error is about.
        const port = Number(/:(\d{1,5})\b(?!.*:\d)/.exec(conflict)?.[1]) || this.port;
        const owner = await this.portOwnerImpl(port).catch(() => undefined);
        this.portOwner = owner;
        return { ok: false, code: 'PORT_IN_USE', message: `JARVIS could not open port ${port}: it is already in use${owner ? ` by ${owner.name} (PID ${owner.pid})` : ''}.` };
      }
      const why = exited.error ? exited.error.message : `exit code ${exited.code ?? exited.signal}`;
      const last = this.tail.filter((l) => /error|fatal|cannot|failed/i.test(l)).slice(-1)[0];
      return { ok: false, code: 'CORE_EXITED', message: `JARVIS exited during startup (${why})${last ? `: ${last}` : ''}` };
    }
    this.log(`JARVIS did not answer within ${this.options.readyTimeoutMs} ms; stopping that attempt`);
    await this.terminate(child);
    return { ok: false, code: 'READY_TIMEOUT', message: `JARVIS did not answer on ${this.baseUrl} within ${Math.round(this.options.readyTimeoutMs / 1000)} s` };
  }

  /** A core that was ready and then died is restarted, a bounded number of times. */
  onChildExit(child, code, signal) {
    if (child !== this.child) return;
    this.child = undefined;
    if (this.stopping || this.state !== 'ready') return;
    this.lastError = { code: 'CORE_EXITED', message: `JARVIS stopped unexpectedly (exit code ${code ?? signal})` };
    this.log(this.lastError.message);
    if (this.crashRestarts >= this.options.maxCrashRestarts) {
      this.fail('CORE_EXITED', `${this.lastError.message}; not restarting again after ${this.crashRestarts} restart(s). Use Retry.`);
      return;
    }
    this.crashRestarts += 1;
    this.attempts = 0;
    this.setState('failed');
    void this.sleepImpl(this.options.restartDelayMs).then(() => { if (!this.stopping) return this.ensure(); });
  }

  async terminate(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    let graceful = false;
    try {
      if (child.connected && typeof child.send === 'function') { child.send({ type: SHUTDOWN_MESSAGE }); graceful = true; }
    } catch { /* channel already closed */ }
    if (graceful) {
      const timer = this.sleepImpl(this.options.stopTimeoutMs).then(() => 'timeout');
      if ((await Promise.race([gone.then(() => 'exited'), timer])) === 'exited') return;
      this.log(`JARVIS did not stop within ${this.options.stopTimeoutMs} ms; ending its process tree`);
    }
    if (child.pid) await this.killTreeImpl(child.pid);
    await Promise.race([gone, this.sleepImpl(this.options.stopTimeoutMs)]);
  }

  /** Stops only the core this supervisor started. A JARVIS that was already running is left alone. */
  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) { if (this.state !== 'external') this.setState('stopped'); return this.diagnostics(); }
    this.setState('stopping');
    this.log(`stopping the JARVIS core this supervisor started (PID ${child.pid})`);
    await this.terminate(child);
    this.child = undefined;
    this.setState('stopped');
    return this.diagnostics();
  }
}

async function cli() {
  const args = process.argv.slice(2);
  const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const supervisor = new CoreSupervisor({ projectDir, logFile: path.join(projectDir, 'data', 'logs', 'core-supervisor.log') });
  if (args.includes('--check')) {
    const probe = await probeJarvis(supervisor.baseUrl);
    const owner = probe.state === 'down' ? undefined : await findPortOwner(supervisor.port);
    console.log(JSON.stringify({ url: supervisor.baseUrl, ...probe, portOwner: owner }, null, 2));
    process.exit(probe.state === 'jarvis' ? 0 : 1);
  }
  supervisor.on('log', (line) => console.log(line));
  const result = await supervisor.ensure();
  if (result.state === 'failed') {
    console.error(`\nJARVIS is not running: ${result.lastError?.message}\nLog: ${result.logFile}`);
    process.exit(1);
  }
  if (result.state === 'external') { console.log('Nothing to supervise; exiting.'); return; }
  console.log(`\nJARVIS is running on ${result.url} (PID ${result.ownedPid}). Press Ctrl+C to stop it.`);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void supervisor.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  supervisor.on('state', (state) => { if (state === 'failed' && supervisor.lastError?.message.includes('not restarting')) process.exit(1); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((error) => { console.error(error?.message ?? error); process.exit(1); });
}
