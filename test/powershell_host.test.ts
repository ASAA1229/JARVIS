import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PowerShellHost } from '../src/adapters/powershellHost.js';
import { classifyPowerShellError } from '../src/adapters/windowsWindows.js';

type Reply = (id: string, script: string, child: FakeChild) => void;

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  scripts: string[] = [];
  stdin: Writable;
  constructor(reply: Reply) {
    super();
    this.stdin = new Writable({
      write: (chunk, _enc, done) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const [id, encoded] = line.split(' ');
          const script = Buffer.from(encoded, 'base64').toString('utf8');
          this.scripts.push(script);
          reply(id, script, this);
        }
        done();
      },
    });
  }
  frame(id: string, status: 'ok' | 'err', text: string) {
    this.stdout.write(`@@JARVIS ${id} ${status} ${Buffer.from(text, 'utf8').toString('base64')}\r\n`);
  }
  kill() { this.killed = true; setImmediate(() => this.emit('exit', null, 'SIGTERM')); return true; }
  unref() {}
}

function fakeHost(reply: Reply, idleMs = 60_000) {
  const children: FakeChild[] = [];
  const host = new PowerShellHost({ idleMs, spawnProcess: () => { const c = new FakeChild(reply); children.push(c); return c as unknown as ChildProcessWithoutNullStreams; } });
  return { host, children };
}

test('one host serves many calls in order and frames survive chunking and stray output', async () => {
  const { host, children } = fakeHost((id, script, child) => {
    const framed = `@@JARVIS ${id} ok ${Buffer.from('out:' + script).toString('base64')}\n`;
    child.stdout.write('stray line\n' + framed.slice(0, 7));
    setImmediate(() => child.stdout.write(framed.slice(7)));
  });
  const results = await Promise.all([host.run('a', { timeoutMs: 1000 }), host.run('b', { timeoutMs: 1000 }), host.run('c', { timeoutMs: 1000 })]);
  assert.deepEqual(results, ['out:a', 'out:b', 'out:c']);
  assert.equal(children.length, 1, 'the host is started once and reused');
  host.dispose();
});

test('terminating script errors keep their markers for the shared classifier', async () => {
  const { host } = fakeHost((id, _s, child) => child.frame(id, 'err', 'TARGET_MISMATCH'));
  const error = await host.run('x', { timeoutMs: 1000 }).catch((e) => e);
  assert.equal(classifyPowerShellError(error).kind, 'target_mismatch');
  host.dispose();
});

test('a timeout kills the host (side effects unknown) and the next call gets a fresh host', async () => {
  let calls = 0;
  const { host, children } = fakeHost((id, _s, child) => { if (++calls > 1) child.frame(id, 'ok', 'fine'); });
  const error = await host.run('hang', { timeoutMs: 30 }).catch((e) => e);
  assert.equal(classifyPowerShellError(error).kind, 'timeout');
  assert.equal(children[0].killed, true);
  assert.equal(await host.run('next', { timeoutMs: 1000 }), 'fine');
  assert.equal(children.length, 2);
  host.dispose();
});

test('aborting cancels the running script and later calls still work', async () => {
  const { host, children } = fakeHost((id, script, child) => { if (script !== 'long') child.frame(id, 'ok', 'after'); });
  const controller = new AbortController();
  const running = host.run('long', { timeoutMs: 5000, signal: controller.signal }).catch((e) => e);
  await new Promise((r) => setImmediate(r)); // let the script reach the host before aborting
  assert.deepEqual(children[0].scripts, ['long']);
  controller.abort();
  assert.equal(classifyPowerShellError(await running, controller.signal).kind, 'cancelled');
  assert.equal(children[0].killed, true, 'the running script is stopped, not left acting');
  const pre = new AbortController(); pre.abort();
  assert.equal(classifyPowerShellError(await host.run('x', { timeoutMs: 100, signal: pre.signal }).catch((e) => e), pre.signal).kind, 'cancelled');
  assert.equal(await host.run('again', { timeoutMs: 1000 }), 'after');
  host.dispose();
});

test('a host that dies mid-call is reported as unknown side effects, never as a clean failure', async () => {
  const { host } = fakeHost((_id, _s, child) => setImmediate(() => child.emit('exit', 1, null)));
  const error = await host.run('x', { timeoutMs: 1000 }).catch((e) => e);
  const classified = classifyPowerShellError(error);
  assert.equal(classified.kind, 'timeout');
  assert.match(classified.message, /side effects are unknown/);
});

test('output beyond the size cap is refused', async () => {
  const host = new PowerShellHost({ maxOutputBytes: 100, spawnProcess: () => new FakeChild((_id, _s, child) => child.stdout.write('x'.repeat(500))) as unknown as ChildProcessWithoutNullStreams });
  const error = await host.run('x', { timeoutMs: 1000 }).catch((e) => e);
  assert.match(String(error.message), /size limit/);
});

test('an idle host shuts itself down', async () => {
  const { host, children } = fakeHost((id, _s, child) => child.frame(id, 'ok', 'x'), 20);
  await host.run('x', { timeoutMs: 1000 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(children[0].killed, true);
});

test('real Windows PowerShell host: isolation, console output, errors, Unicode', { skip: process.platform !== 'win32' }, async () => {
  const host = new PowerShellHost();
  try {
    const first = await host.run('$leak = 1; [Console]::Out.WriteLine("ACT mouse 3,4"); "pipeline é"', { timeoutMs: 30_000 });
    assert.match(first, /ACT mouse 3,4/);
    assert.match(first, /pipeline é/);
    assert.equal((await host.run('if ($null -eq $leak) { "isolated" } else { "leaked" }', { timeoutMs: 10_000 })).trim(), 'isolated');
    // Non-terminating errors are left out of stdout, as with the one-shot runner.
    assert.equal((await host.run('Get-Item C:\\jarvis-no-such-path; "after"', { timeoutMs: 10_000 })).trim(), 'after');
    const error = await host.run("$ErrorActionPreference = 'Stop'; throw 'POINT_COVERED'", { timeoutMs: 10_000 }).catch((e) => e);
    assert.equal(classifyPowerShellError(error).kind, 'target_mismatch');
    const started = Date.now();
    for (let i = 0; i < 5; i++) await host.run('1', { timeoutMs: 10_000 });
    assert.ok(Date.now() - started < 2_000, 'warm calls must not pay a process start each');
    assert.equal(host.starts, 1);
  } finally {
    host.dispose();
  }
});
