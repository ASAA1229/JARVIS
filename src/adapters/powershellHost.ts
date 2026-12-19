/**
 * Persistent Windows PowerShell host.
 *
 * Starting powershell.exe costs about 0.5-1.5 s per call, which made every
 * computer-use step slow. This keeps one STA PowerShell process alive and feeds
 * it scripts over stdin, so a warm call costs milliseconds and loaded assemblies
 * (UI Automation, System.Drawing, Add-Type helpers) are reused.
 *
 * Behaviour matches one-shot `powershell.exe -EncodedCommand` as far as callers
 * can tell:
 * - each script runs in its own child scope, so variables never leak between calls;
 * - stdout is pipeline output plus anything written with [Console]::Out;
 *   non-terminating error records are dropped from the output, as stderr was;
 * - a terminating error rejects with `stderr` set to its message, so
 *   classifyPowerShellError sees the same markers (TARGET_MISMATCH, ...).
 *
 * Calls run one at a time (one desktop, one input queue). A timeout or abort
 * kills the host, because the script may still be running and its side effects
 * are unknown; the next call starts a fresh host. The host exits by itself after
 * an idle period and never keeps Node alive.
 */
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

/** Runs inside the host: read one base64 script per line, answer with one framed line. */
const BOOTSTRAP = [
  '$ProgressPreference = "SilentlyContinue"',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$jarvisIn = [Console]::In; $jarvisOut = [Console]::Out',
  'while ($true) {',
  '  $jarvisLine = $jarvisIn.ReadLine(); if ($null -eq $jarvisLine) { break }',
  "  $jarvisSp = $jarvisLine.IndexOf(' '); $jarvisId = $jarvisLine.Substring(0, $jarvisSp)",
  '  $jarvisStatus = "ok"; $jarvisText = ""; $jarvisWriter = New-Object IO.StringWriter',
  '  try {',
  '    $jarvisCode = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($jarvisLine.Substring($jarvisSp + 1)))',
  '    [Console]::SetOut($jarvisWriter)',
  '    $jarvisResult = & ([ScriptBlock]::Create($jarvisCode)) 2>&1 | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Out-String -Width 1000000',
  '    $jarvisText = $jarvisWriter.ToString() + $jarvisResult',
  '  } catch {',
  '    $jarvisStatus = "err"; $jarvisText = $_.Exception.Message',
  '  } finally { [Console]::SetOut($jarvisOut) }',
  "  $jarvisOut.WriteLine('@@JARVIS ' + $jarvisId + ' ' + $jarvisStatus + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($jarvisText)))",
  '  $jarvisOut.Flush()',
  '}',
].join('\n');

const FRAME = /^@@JARVIS (\d+) (ok|err) ([A-Za-z0-9+/=]*)$/;

export interface PowerShellHostOptions {
  /** Shut the host down after this long without calls. Default 120 s. */
  idleMs?: number;
  /** Largest accepted result. Default 4 MiB, the same as the one-shot runner. */
  maxOutputBytes?: number;
  /** Replaces child_process.spawn in tests. */
  spawnProcess?: () => ChildProcessWithoutNullStreams;
}

interface Pending {
  id: string;
  resolve: (output: string) => void;
  reject: (error: unknown) => void;
}

/** Shaped like an execFile failure so the existing classifier handles it unchanged. */
function hostError(message: string, extra: Record<string, unknown>): Error {
  return Object.assign(new Error(message), extra);
}

export class PowerShellHost {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = '';
  private pending?: Pending;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 0;
  private idleTimer?: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly maxOutputBytes: number;
  private readonly spawnProcess: () => ChildProcessWithoutNullStreams;
  /** Hosts started so far; exposed for tests and diagnostics. */
  public starts = 0;

  constructor(options: PowerShellHostOptions = {}) {
    this.idleMs = options.idleMs ?? 120_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;
    this.spawnProcess = options.spawnProcess ?? (() => spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(BOOTSTRAP, 'utf16le').toString('base64')],
      { windowsHide: true },
    ));
  }

  /** Run one script; calls are queued and executed one at a time. */
  public run(script: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<string> {
    const job = this.queue.then(() => this.execute(script, options));
    this.queue = job.catch(() => undefined);
    return job;
  }

  /** Stop the host now; a later call starts a new one. */
  public dispose(): void {
    clearTimeout(this.idleTimer);
    this.kill(hostError('The PowerShell host was stopped.', { stderr: 'HOST_EXITED' }));
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = this.spawnProcess();
    this.starts++;
    this.child = child;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(child, chunk));
    child.stderr.on('data', () => undefined); // drained; error text arrives in frames
    child.stdin.on('error', () => undefined); // a dead host is reported through 'exit'
    const gone = (error?: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      const failure = error && (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? hostError('Windows PowerShell is not available on this host.', { stderr: 'powershell.exe not found' })
        : hostError('The PowerShell host stopped during the operation; its side effects are unknown.', { stderr: 'HOST_EXITED' });
      this.failPending(failure);
    };
    child.on('error', gone);
    child.on('exit', () => gone());
    // The host must never keep JARVIS (or a test run) alive on its own.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr] as unknown as Array<{ unref?: () => void }>) stream.unref?.();
    return child;
  }

  private onData(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.child !== child) return;
    this.buffer += chunk;
    if (this.buffer.length > this.maxOutputBytes * 1.4 + 64) {
      this.kill(hostError('PowerShell output exceeded the size limit.', { stderr: 'maxBuffer exceeded' }));
      return;
    }
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      const frame = line.match(FRAME);
      if (!frame || !this.pending || frame[1] !== this.pending.id) continue; // stray output or a stale frame
      const text = Buffer.from(frame[3], 'base64').toString('utf8');
      const done = this.pending;
      this.pending = undefined;
      if (frame[2] === 'ok') done.resolve(text);
      else done.reject(hostError(text, { stderr: text, code: 1 }));
    }
  }

  private execute(script: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<string> {
    clearTimeout(this.idleTimer);
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(hostError('The operation was cancelled.', { name: 'AbortError', code: 'ABORT_ERR' }));
    return new Promise<string>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.ensureStarted();
      } catch (error) {
        reject(error);
        return;
      }
      const id = String(++this.nextId);
      const timer = setTimeout(() => {
        // The script may still be acting: kill it and report unknown side effects.
        this.kill(hostError('PowerShell timed out.', { killed: true, signal: 'SIGTERM' }));
      }, options.timeoutMs);
      const onAbort = () => this.kill(hostError('The operation was cancelled.', { name: 'AbortError', code: 'ABORT_ERR' }));
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.scheduleIdle();
      };
      this.pending = {
        id,
        resolve: (output) => { settle(); resolve(output); },
        reject: (error) => { settle(); reject(error); },
      };
      child.stdin.write(id + ' ' + Buffer.from(script, 'utf8').toString('base64') + '\n');
    });
  }

  private failPending(error: Error): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  private kill(error: Error): void {
    const child = this.child;
    this.child = undefined;
    this.failPending(error);
    if (child) {
      try { child.stdin.end(); } catch { /* already closed */ }
      try { child.kill(); } catch { /* already gone */ }
    }
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pending) this.kill(hostError('idle', { stderr: 'HOST_EXITED' }));
    }, this.idleMs);
    this.idleTimer.unref();
  }
}
