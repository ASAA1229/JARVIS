// Unit tests for the Companion's core supervisor. Only fake processes and fake probes: nothing is started,
// no port is opened and no real program is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CoreSupervisor, SHUTDOWN_MESSAGE, findPortOwner, parseNetstatListener, parseTasklistName, probeJarvis, readPortFromEnvFile, redactSecrets,
} from './core-supervisor.mjs';

class FakeChild extends EventEmitter {
  constructor(pid, { exitOnShutdown = true } = {}) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.connected = true;
    this.sent = [];
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitOnShutdown = exitOnShutdown;
  }
  send(message) {
    this.sent.push(message);
    if (this.exitOnShutdown && message?.type === SHUTDOWN_MESSAGE) setImmediate(() => this.exit(0));
    return true;
  }
  exit(code) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.connected = false;
    this.emit('exit', code, null);
  }
}

async function makeProject({ tsx = true, env } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'jarvis-supervisor-'));
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, 'src', 'index.ts'), '// fake');
  if (tsx) await mkdir(path.join(dir, 'node_modules', 'tsx'), { recursive: true });
  if (env !== undefined) await writeFile(path.join(dir, '.env'), env);
  return dir;
}

/** A supervisor wired to fakes. `world.listening` says whether the fake core answers /api/status. */
function harness(projectDir, overrides = {}) {
  const world = { listening: false, foreign: false, spawned: [], killed: [], owners: [], onSpawn: undefined };
  const supervisor = new CoreSupervisor({
    projectDir,
    port: 3000,
    readyTimeoutMs: 200,
    probeIntervalMs: 1,
    restartDelayMs: 1,
    stopTimeoutMs: 30,
    probeImpl: async () => {
      if (world.foreign) return { state: 'foreign', detail: 'HTTP 200 without a JARVIS status body' };
      return world.listening ? { state: 'jarvis', status: 'ONLINE' } : { state: 'down', detail: 'connection refused' };
    },
    portOwnerImpl: async (port) => { world.owners.push(port); return { pid: 4242, name: 'other.exe' }; },
    killTreeImpl: async (pid) => {
      world.killed.push(pid);
      const child = world.spawned.find((c) => c.pid === pid);
      setImmediate(() => child?.exit(1));
    },
    spawnImpl: (command, args, options) => {
      const child = new FakeChild(1000 + world.spawned.length, overrides.childOptions);
      child.command = command; child.args = args; child.options = options;
      world.spawned.push(child);
      world.onSpawn?.(child, world);
      return child;
    },
    ...overrides,
  });
  return { supervisor, world };
}

test('an already running JARVIS is reused, never started twice, and never stopped by the supervisor', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.listening = true;
  const result = await supervisor.ensure();
  assert.equal(result.state, 'external');
  assert.equal(world.spawned.length, 0);
  await supervisor.stop();
  assert.equal(world.killed.length, 0);
  assert.equal(supervisor.state, 'external');
});

test('starts the core when nothing answers and waits until /api/status is ready', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 20);
  const states = [];
  supervisor.on('state', (s) => states.push(s));
  const result = await supervisor.ensure();
  assert.equal(result.state, 'ready');
  assert.equal(result.ownedPid, 1000);
  assert.equal(world.spawned.length, 1);
  const [child] = world.spawned;
  assert.equal(child.command, 'node');
  assert.deepEqual(child.args, ['--import', 'tsx', 'src/index.ts']);
  assert.equal(child.options.cwd, path.resolve(dir));
  assert.equal(child.options.stdio[3], 'ipc');
  assert.equal(child.options.windowsHide, true);
  assert.deepEqual(states, ['checking', 'starting', 'ready']);
});

test('a port held by another program is reported with its PID and name, and nothing is started', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.foreign = true;
  const result = await supervisor.ensure();
  assert.equal(result.state, 'failed');
  assert.equal(result.lastError.code, 'PORT_IN_USE');
  assert.match(result.lastError.message, /Port 3000 is in use by other\.exe \(PID 4242\)/);
  assert.deepEqual(result.portOwner, { pid: 4242, name: 'other.exe' });
  assert.equal(world.spawned.length, 0);
});

test('a core that exits during startup is retried a bounded number of times, then reported with its last lines', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'logs', 'core-supervisor.log');
  const { supervisor, world } = harness(dir, { logFile, maxStartAttempts: 3 });
  world.onSpawn = (child) => setTimeout(() => {
    child.stderr.emit('data', 'Fatal initialization error: Could not load .env; check its dotenv syntax\n');
    child.exit(1);
  }, 5);
  const result = await supervisor.ensure();
  assert.equal(result.state, 'failed');
  assert.equal(world.spawned.length, 3, 'exactly maxStartAttempts starts, no endless loop');
  assert.equal(result.lastError.code, 'CORE_EXITED');
  assert.match(result.lastError.message, /after 3 attempt\(s\).*exit code 1.*Could not load \.env/);
  assert.ok(result.lastLines.some((l) => l.includes('Fatal initialization error')));
  const log = await readFile(logFile, 'utf8');
  assert.match(log, /\[core\] Fatal initialization error/);
  assert.match(log, /\[supervisor\] start attempt 3\/3 failed/);
});

test('EADDRINUSE from any core listener names that port and its owner, without retrying', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.onSpawn = (child) => setTimeout(() => {
    child.stderr.emit('data', 'Fatal initialization error: listen EADDRINUSE: address already in use 127.0.0.1:54403\n');
    child.exit(1);
  }, 5);
  const result = await supervisor.ensure();
  assert.equal(result.lastError.code, 'PORT_IN_USE');
  assert.match(result.lastError.message, /port 54403.*other\.exe \(PID 4242\)/);
  assert.deepEqual(world.owners, [54403]);
  assert.equal(world.spawned.length, 1);
});

test('a core that never becomes ready is stopped (graceful request, then its process tree) and reported', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir, { readyTimeoutMs: 30, maxStartAttempts: 1, childOptions: { exitOnShutdown: false } });
  const result = await supervisor.ensure();
  assert.equal(result.state, 'failed');
  assert.equal(result.lastError.code, 'READY_TIMEOUT');
  assert.deepEqual(world.spawned[0].sent, [{ type: SHUTDOWN_MESSAGE }]);
  assert.deepEqual(world.killed, [1000]);
});

test('Retry after a failure gets a fresh budget and recovers', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir, { maxStartAttempts: 2 });
  let healthy = false;
  world.onSpawn = (child, w) => setTimeout(() => { if (healthy) w.listening = true; else child.exit(1); }, 5);
  assert.equal((await supervisor.ensure()).state, 'failed');
  assert.equal(world.spawned.length, 2);
  healthy = true;
  const result = await supervisor.retry();
  assert.equal(result.state, 'ready');
  assert.equal(result.lastError, undefined);
  assert.equal(world.spawned.length, 3);
});

test('concurrent ensure calls (Retry clicked twice) share one start', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 10);
  const [a, b] = await Promise.all([supervisor.retry(), supervisor.retry()]);
  assert.equal(a.state, 'ready');
  assert.equal(b.state, 'ready');
  assert.equal(world.spawned.length, 1);
});

test('stop() asks the core to shut down over IPC and does not kill it when it exits in time', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir);
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 5);
  await supervisor.ensure();
  const child = world.spawned[0];
  const result = await supervisor.stop();
  assert.equal(result.state, 'stopped');
  assert.deepEqual(child.sent, [{ type: SHUTDOWN_MESSAGE }]);
  assert.equal(child.exitCode, 0);
  assert.deepEqual(world.killed, []);
  assert.equal(result.ownedPid, undefined);
});

test('stop() ends the process tree when the core ignores the shutdown request', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir, { childOptions: { exitOnShutdown: false } });
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 5);
  await supervisor.ensure();
  await supervisor.stop();
  assert.deepEqual(world.killed, [1000]);
  assert.equal(world.spawned[0].exitCode, 1);
});

test('a ready core that crashes is restarted a bounded number of times', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir, { maxCrashRestarts: 1 });
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 5);
  await supervisor.ensure();
  const waitFor = (state) => new Promise((resolve) => {
    const onState = (s) => { if (s === state) { supervisor.off('state', onState); resolve(); } };
    supervisor.on('state', onState);
  });

  let ready = waitFor('ready');
  world.listening = false;
  world.spawned[0].exit(3);
  await ready;
  assert.equal(world.spawned.length, 2, 'first crash: restarted');

  const failed = new Promise((resolve) => {
    const onState = (s, d) => { if (s === 'failed' && /not restarting/.test(d.lastError?.message ?? '')) resolve(d); };
    supervisor.on('state', onState);
  });
  world.listening = false;
  world.spawned[1].exit(3);
  const diag = await failed;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(world.spawned.length, 2, 'second crash: no further restart');
  assert.equal(diag.lastError.code, 'CORE_EXITED');

  // Retry still works after the crash budget is spent.
  ready = supervisor.retry();
  assert.equal((await ready).state, 'ready');
  assert.equal(world.spawned.length, 3);
});

test('a stop() during the crash-restart delay does not start the core again', async (t) => {
  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const { supervisor, world } = harness(dir, { restartDelayMs: 20 });
  world.onSpawn = (child, w) => setTimeout(() => { w.listening = true; }, 5);
  await supervisor.ensure();
  world.listening = false;
  world.spawned[0].exit(3);
  await supervisor.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(world.spawned.length, 1);
});

test('missing dependencies or project files are reported instead of spawning', async (t) => {
  const noTsx = await makeProject({ tsx: false }); t.after(() => rm(noTsx, { recursive: true, force: true }));
  const a = harness(noTsx);
  const result = await a.supervisor.ensure();
  assert.equal(result.lastError.code, 'DEPENDENCIES_MISSING');
  assert.match(result.lastError.message, /npm install/);
  assert.equal(a.world.spawned.length, 0);

  const empty = await mkdtemp(path.join(os.tmpdir(), 'jarvis-supervisor-empty-')); t.after(() => rm(empty, { recursive: true, force: true }));
  const b = harness(empty);
  assert.equal((await b.supervisor.ensure()).lastError.code, 'PROJECT_NOT_FOUND');
});

test('the port comes from JARVIS .env (PORT only) when not given', async (t) => {
  const dir = await makeProject({ env: 'SOME_KEY=abc\nPORT=3100 # local\n' }); t.after(() => rm(dir, { recursive: true, force: true }));
  const supervisor = new CoreSupervisor({ projectDir: dir, port: undefined });
  assert.equal(supervisor.port, 3100);
  assert.equal(supervisor.baseUrl, 'http://127.0.0.1:3100/');
  assert.equal(readPortFromEnvFile(path.join(dir, 'missing.env')), undefined);
  const other = await makeProject({ env: 'PORT=\n' }); t.after(() => rm(other, { recursive: true, force: true }));
  assert.equal(new CoreSupervisor({ projectDir: other, port: undefined }).port, 3000);
});

test('probeJarvis tells JARVIS, refused connections and other programs apart', async () => {
  const refused = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
  assert.equal((await probeJarvis('http://127.0.0.1:3000/', { fetchImpl: refused })).state, 'down');
  const jarvis = async (url) => {
    assert.equal(String(url), 'http://127.0.0.1:3000/api/status');
    return new Response(JSON.stringify({ status: 'DEGRADED', checks: { auditIntegrity: false } }), { status: 200 });
  };
  assert.deepEqual(await probeJarvis('http://127.0.0.1:3000/', { fetchImpl: jarvis }), { state: 'jarvis', status: 'DEGRADED' });
  const html = async () => new Response('<html>dev server</html>', { status: 200 });
  assert.equal((await probeJarvis('http://127.0.0.1:3000/', { fetchImpl: html })).state, 'foreign');
  const hung = async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  assert.equal((await probeJarvis('http://127.0.0.1:3000/', { fetchImpl: hung, timeoutMs: 10 })).state, 'unresponsive');
});

test('port owner lookup parses netstat and tasklist output', async () => {
  const netstat = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:30000        0.0.0.0:0              LISTENING       11',
    '  TCP    127.0.0.1:3000         127.0.0.1:60857        ESTABLISHED     12',
    '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       40284',
  ].join('\r\n');
  assert.equal(parseNetstatListener(netstat, 3000), 40284);
  assert.equal(parseNetstatListener(netstat, 3001), undefined);
  assert.equal(parseTasklistName('"node.exe","40284","Console","1","120,000 K"\r\n'), 'node.exe');
  assert.equal(parseTasklistName('INFO: No tasks are running which match the specified criteria.'), undefined);
  const calls = [];
  const runImpl = async (file, args) => { calls.push([file, ...args]); return file === 'netstat' ? netstat : '"node.exe","40284","Console","1","1 K"'; };
  assert.deepEqual(await findPortOwner(3000, { runImpl, platform: 'win32' }), { pid: 40284, name: 'node.exe' });
  assert.deepEqual(calls[1], ['tasklist', '/FI', 'PID eq 40284', '/FO', 'CSV', '/NH']);
});

test('one-time codes and credentials printed by the core never reach the log file or the offline page', async (t) => {
  // Obviously fake values, split so secret scanners do not mistake them for real ones.
  const fakeCode = 'FAKE' + 'setupcode' + '0123456789abcdefghijklmnopqrstuv';
  const fakeUrl = 'postgres://' + 'user:' + 'fakepass' + '@localhost/db';
  assert.equal(redactSecrets(`One-time Studio setup code: ${fakeCode}`), 'One-time Studio setup code: [redacted]');
  assert.equal(redactSecrets(`connecting to ${fakeUrl}`), 'connecting to postgres://[redacted]@localhost/db');
  assert.equal(redactSecrets('open http://127.0.0.1:3000/studio?token=' + 'abc' + 'def'), 'open http://127.0.0.1:3000/studio?token=[redacted]');
  assert.equal(redactSecrets(`bare ${fakeCode} value`), 'bare [redacted] value');
  assert.equal(redactSecrets('JARVIS site AI gateway is listening (site keys: npm run site-key -- list)'), 'JARVIS site AI gateway is listening (site keys: npm run site-key -- list)');

  const dir = await makeProject(); t.after(() => rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'core.log');
  const { supervisor, world } = harness(dir, { logFile, maxStartAttempts: 1 });
  world.onSpawn = (child) => setTimeout(() => { child.stdout.emit('data', `One-time Studio setup code: ${fakeCode}\n`); child.exit(1); }, 5);
  const result = await supervisor.ensure();
  assert.ok(!result.lastLines.join('\n').includes(fakeCode));
  assert.ok(!(await readFile(logFile, 'utf8')).includes(fakeCode));
});
