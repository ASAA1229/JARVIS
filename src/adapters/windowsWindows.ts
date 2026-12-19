import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionResult, FailureKind, VerificationOutcome } from '../core/types.js';
import { PAYMENT_SUBSTRING_PATTERN } from '../policy/exclusions.js';

const execFileAsync = promisify(execFile);

/** Payment and financial software is excluded from general-purpose control. */
export const FINANCIAL_APP_PATTERN = PAYMENT_SUBSTRING_PATTERN;

/** Thrown by Windows adapters; carries a machine-readable failure kind. */
export class WindowsAgentError extends Error {
  public readonly kind?: FailureKind;
  constructor(kind: FailureKind | undefined, message: string) {
    super(message);
    this.name = 'WindowsAgentError';
    this.kind = kind;
  }
}

/**
 * Convert an execFile/PowerShell failure into a WindowsAgentError without leaking
 * the encoded script (execFile embeds the full command line in `error.message`).
 */
export function classifyPowerShellError(error: unknown, signal?: AbortSignal): WindowsAgentError {
  if (error instanceof WindowsAgentError) return error;
  if (signal?.aborted) return new WindowsAgentError('cancelled', 'The Windows operation was cancelled.');
  // Plain validation errors thrown by our own code (not by execFile) are safe to show.
  if (error instanceof Error && !('cmd' in error) && !('stderr' in error) && !('killed' in error)) {
    return new WindowsAgentError(undefined, error.message.slice(0, 200));
  }
  const candidate = error as { killed?: boolean; code?: string | number; stderr?: unknown; message?: unknown } | undefined;
  if (candidate?.killed === true || candidate?.code === 'ETIMEDOUT') {
    return new WindowsAgentError('timeout', 'The Windows operation timed out; its side effects are unknown.');
  }
  const stderr = typeof candidate?.stderr === 'string' ? candidate.stderr : '';
  // The persistent PowerShell host died while a script ran: like a timeout, its side effects are unknown.
  if (stderr === 'HOST_EXITED') {
    return new WindowsAgentError('timeout', 'The PowerShell host stopped during the operation; its side effects are unknown.');
  }
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  const haystack = stderr + ' ' + message;
  if (haystack.includes('DESKTOP_LOCKED')) {
    return new WindowsAgentError('locked_session', 'The Windows desktop is locked or disconnected; no action was taken.');
  }
  // Computer-use pointer guards: all of these are raised before any input is sent.
  if (haystack.includes('POINT_OUTSIDE_TARGET')) {
    return new WindowsAgentError('target_mismatch', 'The point is outside the target window; no input was sent.');
  }
  if (haystack.includes('POINT_COVERED')) {
    return new WindowsAgentError('target_mismatch', 'Another window covers that point; no input was sent.');
  }
  if (haystack.includes('ELEMENT_MOVED')) {
    return new WindowsAgentError('target_mismatch', 'The control is no longer at that point (the UI changed); no input was sent.');
  }
  if (haystack.includes('WINDOW_MINIMIZED')) {
    return new WindowsAgentError('unavailable', 'The target window is minimized; restore it first. No input was sent.');
  }
  if (haystack.includes('OCR_UNAVAILABLE')) {
    return new WindowsAgentError('unavailable', 'Windows text recognition is not available for the current language; install a Windows OCR language pack.');
  }
  if (haystack.includes('TARGET_MISMATCH')) {
    return new WindowsAgentError('target_mismatch', 'The foreground window is not the intended application; no action was taken.');
  }
  if (haystack.includes('CLIPBOARD_EMPTY')) {
    return new WindowsAgentError('unavailable', 'The clipboard has no text to paste; nothing was sent.');
  }
  if (haystack.includes('NO_WINDOW') || haystack.includes('Cannot find a process')) {
    return new WindowsAgentError('unavailable', 'The target application or window is not available.');
  }
  if (haystack.includes('policy blocks')) {
    const line = (stderr || message).split(/\r?\n/).find((entry) => entry.includes('policy blocks')) || 'Blocked by JARVIS policy.';
    return new WindowsAgentError('blocked', line.trim().slice(0, 200));
  }
  const firstLine = stderr.split(/\r?\n/).find((entry) => entry.trim()) || 'The Windows operation failed.';
  return new WindowsAgentError(undefined, firstLine.trim().slice(0, 200));
}

/**
 * Build a failure ExecutionResult. When side effects may already have happened
 * (timeout or cancellation after input was sent) the outcome is UNCERTAIN, not a
 * clean failure, so callers do not blindly retry and duplicate the action.
 */
export function failureResult(
  error: unknown,
  evidence: Record<string, unknown>,
  sideEffectsPossible: boolean,
  signal?: AbortSignal,
): ExecutionResult {
  const classified = classifyPowerShellError(error, signal);
  const uncertain = sideEffectsPossible && (classified.kind === 'timeout' || classified.kind === 'cancelled');
  return {
    success: false,
    outcome: uncertain ? VerificationOutcome.UNCERTAIN : VerificationOutcome.VERIFIED_FAILURE,
    error: classified.message,
    failureKind: classified.kind,
    interrupted: classified.kind === 'cancelled' ? true : undefined,
    evidence: { host: 'windows', ...evidence, ...(classified.kind ? { failureKind: classified.kind } : {}) },
  };
}

/** PowerShell prelude: refuse to act while the interactive desktop is locked. */
export const LOCKED_DESKTOP_GUARD =
  "if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue) { throw 'DESKTOP_LOCKED' }";

export interface WindowInfo {
  pid: number;
  processName: string;
  title: string;
}

export interface WindowTarget {
  pid?: number;
  processName?: string;
  titleContains?: string;
}

function normalizeProcessName(value: string): string {
  return value.trim().toLowerCase().replace(/\.exe$/i, '');
}

export function windowMatches(window: WindowInfo, target: WindowTarget): boolean {
  if (target.pid !== undefined && window.pid !== target.pid) return false;
  if (target.processName !== undefined && normalizeProcessName(window.processName) !== normalizeProcessName(target.processName)) return false;
  if (target.titleContains !== undefined && !window.title.toLowerCase().includes(target.titleContains.toLowerCase())) return false;
  return true;
}

/** Validate a user/planner-supplied window target. Returns an error string or undefined. */
export function validateWindowTarget(target: unknown): string | undefined {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return 'Window target must be an object.';
  const candidate = target as Record<string, unknown>;
  const allowedKeys = new Set(['pid', 'processName', 'titleContains']);
  for (const key of Object.keys(candidate)) if (!allowedKeys.has(key)) return `Unsupported window target field '${key}'.`;
  if (candidate.pid !== undefined && (!Number.isInteger(candidate.pid) || (candidate.pid as number) < 1)) return 'pid must be a positive integer.';
  if (candidate.processName !== undefined && (typeof candidate.processName !== 'string' || !/^[A-Za-z0-9._ -]{1,64}$/.test(candidate.processName))) return 'processName contains unsupported characters.';
  if (candidate.titleContains !== undefined && (typeof candidate.titleContains !== 'string' || candidate.titleContains.trim().length < 1 || candidate.titleContains.length > 80)) return 'titleContains must contain 1-80 characters.';
  if (candidate.pid === undefined && candidate.processName === undefined && candidate.titleContains === undefined) return 'Specify processName and/or titleContains.';
  return undefined;
}

/**
 * Discovers, focuses, and gracefully closes top-level windows using Win32/.NET
 * process APIs. It never force-terminates a process; state-changing calls are
 * gated by the PolicyGateway before either module is called.
 */
export class WindowsWindowManager {
  constructor(private readonly runScript?: (script: string, signal?: AbortSignal, timeoutMs?: number) => Promise<string>) {}

  public isSupportedHost(): boolean {
    return this.runScript !== undefined || process.platform === 'win32';
  }

  private async runPowerShell(script: string, signal?: AbortSignal, timeoutMs = 8_000): Promise<string> {
    if (!this.isSupportedHost()) throw new WindowsAgentError('unsupported', 'Window management is available only on Windows.');
    const guarded = '$ErrorActionPreference = "Stop"; ' + LOCKED_DESKTOP_GUARD + '; ' + script;
    if (this.runScript) {
      try {
        return (await this.runScript(guarded, signal, timeoutMs)).trim();
      } catch (error) {
        throw classifyPowerShellError(error, signal);
      }
    }
    const encoded = Buffer.from(guarded, 'utf16le').toString('base64');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true, signal },
      );
      return stdout.trim();
    } catch (error) {
      throw classifyPowerShellError(error, signal);
    }
  }

  /** Visible top-level windows with titles, excluding financial applications. */
  public async snapshot(signal?: AbortSignal): Promise<WindowInfo[]> {
    const script = [
      '$items = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object -First 80 Id, ProcessName, MainWindowTitle)',
      'ConvertTo-Json -InputObject $items -Compress -Depth 3',
    ].join('; ');
    const output = await this.runPowerShell(script, signal);
    if (!output) return [];
    const parsed = JSON.parse(output) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const windows: WindowInfo[] = [];
    for (const row of rows) {
      const item = row as { Id?: unknown; ProcessName?: unknown; MainWindowTitle?: unknown };
      if (typeof item?.Id !== 'number' || typeof item.ProcessName !== 'string' || typeof item.MainWindowTitle !== 'string') continue;
      if (FINANCIAL_APP_PATTERN.test(item.ProcessName + ' ' + item.MainWindowTitle)) continue;
      windows.push({ pid: item.Id, processName: item.ProcessName, title: item.MainWindowTitle.slice(0, 120) });
    }
    return windows;
  }

  public async listWindows(signal?: AbortSignal): Promise<ExecutionResult> {
    try {
      const windows = await this.snapshot(signal);
      return {
        success: true,
        outcome: VerificationOutcome.VERIFIED_SUCCESS,
        data: { windows },
        evidence: { host: 'windows', mechanism: 'Get-Process main-window enumeration', windowCount: windows.length, financialWindowsExcluded: true },
      };
    } catch (error) {
      return failureResult(error, { operation: 'desktop:list_windows' }, false, signal);
    }
  }

  /** Windows that match a target, from a fresh snapshot. */
  public async findWindows(target: WindowTarget, signal?: AbortSignal): Promise<WindowInfo[]> {
    return (await this.snapshot(signal)).filter((window) => windowMatches(window, target));
  }

  /**
   * Poll for a window that did not exist before an action (optionally matching a
   * target). Returns undefined on timeout; throws only for lock/cancel/host errors.
   */
  public async waitForNewWindow(
    knownPids: ReadonlySet<number>,
    target: WindowTarget | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WindowInfo | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new WindowsAgentError('cancelled', 'Window wait was cancelled.');
      const windows = await this.snapshot(signal);
      const fresh = windows.find((window) => !knownPids.has(window.pid) && (!target || windowMatches(window, target)));
      if (fresh) return fresh;
      await delay(400, undefined, { signal }).catch(() => undefined);
    }
    return undefined;
  }

  /**
   * Bring exactly one matching window to the foreground and verify that Windows
   * actually granted foreground focus to that process.
   */
  public async focusWindow(target: WindowTarget, signal?: AbortSignal): Promise<ExecutionResult> {
    const invalid = validateWindowTarget(target);
    if (invalid) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: invalid, failureKind: 'unsupported', evidence: { host: 'windows', operation: 'desktop:focus_window' } };
    }
    try {
      const matches = await this.findWindows(target, signal);
      if (matches.length === 0) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'No matching application window is open.', failureKind: 'unavailable', evidence: { host: 'windows', operation: 'desktop:focus_window', matches: 0 } };
      }
      if (matches.length > 1) {
        return {
          success: false,
          outcome: VerificationOutcome.VERIFIED_FAILURE,
          error: `${matches.length} windows matched; name the window more precisely so JARVIS does not act on the wrong one.`,
          failureKind: 'target_mismatch',
          evidence: { host: 'windows', operation: 'desktop:focus_window', matches: matches.length, candidates: matches.slice(0, 8).map((window) => `${window.processName}: ${window.title}`) },
        };
      }
      const window = matches[0];
      const script = [
        "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class JarvisFocus { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h, int cmd); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h); [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); [DllImport(\"user32.dll\")] public static extern bool AttachThreadInput(uint a, uint b, bool attach); [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr h); [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId(); [DllImport(\"user32.dll\")] public static extern IntPtr GetAncestor(IntPtr h, uint flags); }' -ErrorAction SilentlyContinue",
        `$p = Get-Process -Id ${window.pid} -ErrorAction Stop`,
        '$h = $p.MainWindowHandle',
        "if ($h -eq [IntPtr]::Zero) { throw 'NO_WINDOW' }",
        // Store (UWP) apps expose an inner CoreWindow hosted by ApplicationFrameHost;
        // focus and verify the top-level root window that actually becomes foreground.
        '$root = [JarvisFocus]::GetAncestor($h, 2)',
        'if ($root -ne [IntPtr]::Zero) { $h = $root }',
        'if ([JarvisFocus]::IsIconic($h)) { [void][JarvisFocus]::ShowWindowAsync($h, 9) }',
        // Windows foreground-lock refuses SetForegroundWindow from a background
        // process. Temporarily sharing input state with the current foreground
        // thread lets the focus change through without injecting any keystroke;
        // the readback below remains the source of truth.
        '$x = [uint32]0',
        '$fgThread = [JarvisFocus]::GetWindowThreadProcessId([JarvisFocus]::GetForegroundWindow(), [ref]$x)',
        '$me = [JarvisFocus]::GetCurrentThreadId()',
        '$attached = ($fgThread -ne 0 -and $fgThread -ne $me) -and [JarvisFocus]::AttachThreadInput($me, $fgThread, $true)',
        'try { [void][JarvisFocus]::BringWindowToTop($h); [void][JarvisFocus]::SetForegroundWindow($h) } finally { if ($attached) { [void][JarvisFocus]::AttachThreadInput($me, $fgThread, $false) } }',
        'Start-Sleep -Milliseconds 350',
        '$fp = [uint32]0',
        '$fh = [JarvisFocus]::GetForegroundWindow()',
        '[void][JarvisFocus]::GetWindowThreadProcessId($fh, [ref]$fp)',
        '[Console]::Out.WriteLine("FOREGROUND_PID=" + $fp)',
        '[Console]::Out.WriteLine("FOREGROUND_IS_TARGET=" + ($fh -eq $h))',
      ].join('; ');
      const output = await this.runPowerShell(script, signal);
      const match = output.match(/FOREGROUND_PID=(\d+)/);
      const foregroundPid = match ? Number(match[1]) : NaN;
      // The exact focused top-level window handle is equally strong evidence; it is
      // what Store apps report, since their frame belongs to ApplicationFrameHost.
      const foregroundIsTarget = /FOREGROUND_IS_TARGET=True/.test(output);
      if (foregroundPid === window.pid || foregroundIsTarget) {
        return {
          success: true,
          outcome: VerificationOutcome.VERIFIED_SUCCESS,
          data: { pid: window.pid, processName: window.processName, title: window.title },
          evidence: { host: 'windows', mechanism: 'SetForegroundWindow + GetForegroundWindow readback', foregroundPidVerified: foregroundPid === window.pid, foregroundWindowVerified: foregroundIsTarget },
        };
      }
      return {
        success: false,
        outcome: VerificationOutcome.VERIFIED_FAILURE,
        error: 'Windows did not grant foreground focus to that window (another window may have focus-lock). No input was sent.',
        failureKind: 'unavailable',
        evidence: { host: 'windows', operation: 'desktop:focus_window', foregroundPidVerified: false },
      };
    } catch (error) {
      return failureResult(error, { operation: 'desktop:focus_window' }, false, signal);
    }
  }

  /** Sends a graceful WM_CLOSE only to one uniquely identified application window. */
  public async closeWindow(target: WindowTarget, signal?: AbortSignal): Promise<ExecutionResult> {
    const invalid = validateWindowTarget(target);
    if (invalid) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: invalid, failureKind: 'unsupported', evidence: { host: 'windows', operation: 'desktop:close_window' } };
    }

    let closeAttempted = false;
    let closeRequested = false;
    try {
      const matches = await this.findWindows(target, signal);
      if (matches.length === 0) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'No matching application window is open.', failureKind: 'unavailable', evidence: { host: 'windows', operation: 'desktop:close_window', matches: 0 } };
      }
      if (matches.length > 1) {
        return {
          success: false,
          outcome: VerificationOutcome.VERIFIED_FAILURE,
          error: `${matches.length} windows matched; name the window more precisely so JARVIS does not close the wrong one.`,
          failureKind: 'target_mismatch',
          evidence: { host: 'windows', operation: 'desktop:close_window', matches: matches.length, candidates: matches.slice(0, 8).map((window) => `${window.processName}: ${window.title}`) },
        };
      }

      const window = matches[0];
      const quote = (value: string) => value.replace(/'/g, "''");
      const script = [
        "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class JarvisCloseWindow { [DllImport(\"user32.dll\", SetLastError=true)] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam); }' -ErrorAction SilentlyContinue",
        `$process = Get-Process -Id ${window.pid} -ErrorAction Stop`,
        `if ($process.ProcessName -ne '${quote(window.processName)}' -or $process.MainWindowTitle -ne '${quote(window.title)}') { throw 'TARGET_MISMATCH' }`,
        '$handle = $process.MainWindowHandle',
        "if ($handle -eq [IntPtr]::Zero) { throw 'NO_WINDOW' }",
        'if (-not [JarvisCloseWindow]::PostMessage($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw "CLOSE_POST_FAILED" }',
        '[Console]::Out.WriteLine("CLOSE_REQUESTED")',
      ].join('; ');
      closeAttempted = true;
      const output = await this.runPowerShell(script, signal);
      if (!output.includes('CLOSE_REQUESTED')) {
        return { success: false, outcome: VerificationOutcome.UNCERTAIN, error: 'Windows did not confirm whether the graceful close request was delivered; check the application before retrying.', evidence: { host: 'windows', operation: 'desktop:close_window', closeRequestOutcomeKnown: false } };
      }
      closeRequested = true;
      await delay(350, undefined, { signal }).catch(() => undefined);
      const remaining = await this.findWindows({ pid: window.pid }, signal);
      if (remaining.length === 0) {
        return {
          success: true,
          outcome: VerificationOutcome.VERIFIED_SUCCESS,
          data: { pid: window.pid, processName: window.processName, title: window.title, status: 'Window closed' },
          evidence: { host: 'windows', mechanism: 'WM_CLOSE + window snapshot readback', closeRequestAcknowledged: true, windowClosed: true, processTerminated: false },
        };
      }
      return {
        success: true,
        outcome: VerificationOutcome.PARTIAL_SUCCESS,
        data: { pid: window.pid, processName: window.processName, title: window.title, status: 'Close requested; window remains open' },
        error: 'The application received a graceful close request but its window remains open, possibly because it is waiting for a save or confirmation.',
        evidence: { host: 'windows', mechanism: 'WM_CLOSE + window snapshot readback', closeRequestAcknowledged: true, windowClosed: false, processTerminated: false },
      };
    } catch (error) {
      return failureResult(error, { operation: 'desktop:close_window', closeRequested }, closeAttempted, signal);
    }
  }
}
