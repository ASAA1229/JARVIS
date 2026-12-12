import { ExecutionResult, VerificationOutcome } from '../core/types.js';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { WindowInfo, WindowsWindowManager } from './windowsWindows.js';
import { isPaymentTarget } from '../policy/exclusions.js';

const execFileAsync = promisify(execFile);
type StartMenuApp = { Name: string; AppID: string };
type StartMenuLookup = (query: string, signal?: AbortSignal) => Promise<StartMenuApp[]>;

async function queryWindowsStartMenu(query: string, signal?: AbortSignal): Promise<StartMenuApp[]> {
  if (process.platform !== 'win32') throw new Error('Dynamic Start menu discovery is available only on Windows.');
  const safeQuery = query.replace(/'/g, "''");
  const script = [
    '$ErrorActionPreference = "Stop"',
    "$q = '" + safeQuery + "'",
    '$all = @(Get-StartApps | Where-Object { $_.Name.IndexOf($q, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 30 Name, AppID)',
    '$all | ConvertTo-Json -Depth 3 -Compress',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    timeout: 8_000, maxBuffer: 128 * 1024, windowsHide: true, signal,
  });
  const output = stdout.trim();
  const parsed = output ? JSON.parse(output) as StartMenuApp[] | StartMenuApp : [];
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((app) =>
    typeof app?.Name === 'string' && typeof app.AppID === 'string',
  );
}

export interface AllowlistedApp {
  id: string;
  name: string;
  executable: string;
  processName: string;
  /** How to recognise this app's window when verifying a launch. */
  windowMatch?: { processNames: string[]; titleContains?: string };
}

/**
 * A launch is verified only when the new window belongs to an expected process.
 * A title substring is an additional constraint, never an alternative identity.
 */
/**
 * Unknown Start-menu apps remain partial unless a conservative process identity
 * hint is available. A matching process plus optional title constraint is
 * required before reporting a discovered launch as independently verified.
 */
export function discoveredLaunchResult(
  selected: { Name: string; AppID: string },
  newWindow?: WindowInfo,
  expectedIdentity?: { processNames: string[]; titleContains?: string },
): ExecutionResult {
  const targetWindowVerified = Boolean(newWindow && expectedIdentity && matchesExpectedAppWindow(newWindow, { windowMatch: expectedIdentity }));
  return {
    success: true,
    outcome: targetWindowVerified ? VerificationOutcome.VERIFIED_SUCCESS : VerificationOutcome.PARTIAL_SUCCESS,
    data: {
      name: selected.Name,
      appId: selected.AppID,
      status: newWindow ? 'Launch requested; a new window appeared' : 'Launch requested',
      ...(targetWindowVerified && newWindow ? {
        windowPid: newWindow.pid,
        windowProcess: newWindow.processName,
        windowTitle: newWindow.title,
        observedWindow: { pid: newWindow.pid, processName: newWindow.processName, title: newWindow.title },
      } : newWindow ? { observedWindow: { pid: newWindow.pid, processName: newWindow.processName, title: newWindow.title } } : {}),
    },
    evidence: {
      discovery: 'Get-StartApps',
      launcher: 'explorer.exe shell:AppsFolder',
      exactOrUniqueMatch: true,
      newWindowDetected: Boolean(newWindow),
      targetWindowVerified,
      verificationLimitation: targetWindowVerified
        ? undefined
        : expectedIdentity
          ? 'No new window owned by the expected process appeared within the verification window.'
          : 'No trusted AppID-to-process identity mapping is available for this app.',
      ...(expectedIdentity ? { expectedProcessNames: expectedIdentity.processNames } : {}),
    },
    error: targetWindowVerified ? undefined : 'Windows accepted the launch request, but JARVIS cannot independently verify that the observed window belongs to the selected application.',
  };
}

/** Conservative identity hints for common Windows inbox apps. Unknown apps remain partial. */
const DISCOVERED_WINDOW_IDENTITIES: Record<string, { processNames: string[]; titleContains?: string }> = {
  'settings': { processNames: ['SystemSettings'], titleContains: 'Settings' },
  'microsoft store': { processNames: ['WinStore.App'], titleContains: 'Microsoft Store' },
  'photos': { processNames: ['Photos', 'Microsoft.Photos'], titleContains: 'Photos' },
  'clock': { processNames: ['Time', 'WindowsAlarms'], titleContains: 'Clock' },
  // Browser process identities are stable enough to bind the subsequent address-bar
  // operation; page titles are intentionally not used as identity evidence.
  'google chrome': { processNames: ['chrome'] },
  'chrome': { processNames: ['chrome'] },
  'microsoft edge': { processNames: ['msedge'] },
  'edge': { processNames: ['msedge'] },
  'mozilla firefox': { processNames: ['firefox'] },
  'firefox': { processNames: ['firefox'] },
  'brave': { processNames: ['brave'] },
  'brave browser': { processNames: ['brave'] },
  'opera': { processNames: ['opera'] },
};

export function discoveredWindowIdentity(name: string): { processNames: string[]; titleContains?: string } | undefined {
  return DISCOVERED_WINDOW_IDENTITIES[name.trim().toLowerCase()];
}

/** Packaged-app AUMID: PackageFamilyName!ApplicationId. */
export const PACKAGED_APP_ID = /^([A-Za-z0-9.-]{1,100}_[a-z0-9]{13})!([A-Za-z0-9._-]{1,64})$/;

/**
 * Desktop Start-menu entries whose AppID is an executable path carry their own
 * trusted process identity (the executable basename). Shell-host processes are
 * never accepted as an identity because they own windows of unrelated apps.
 */
export function appIdProcessIdentity(appId: string): { processNames: string[] } | undefined {
  const match = /(?:^|[\\/])([A-Za-z0-9 ._()+-]{1,80})\.exe$/i.exec(appId.trim());
  return match ? processIdentityFromExecutable(match[1]) : undefined;
}

const SHELL_HOST_PROCESSES = new Set(['explorer', 'applicationframehost', 'cmd', 'powershell', 'pwsh', 'rundll32', 'dllhost', 'svchost', 'conhost', 'win32bridge.server']);

export function processIdentityFromExecutable(executable: string): { processNames: string[] } | undefined {
  const base = executable.trim().split(/[\\/]/).pop()?.replace(/\.exe$/i, '') ?? '';
  if (!base || base.includes('$') || SHELL_HOST_PROCESSES.has(base.toLowerCase())) return undefined;
  return { processNames: [base] };
}

export function matchesExpectedAppWindow(
  window: WindowInfo,
  app: Pick<AllowlistedApp, 'windowMatch'>,
): boolean {
  const match = app.windowMatch;
  if (!match) return false;
  const processName = window.processName.toLowerCase().replace(/\.exe$/, '');
  if (!match.processNames.some((name) => name.toLowerCase().replace(/\.exe$/, '') === processName)) {
    return false;
  }
  return match.titleContains === undefined ||
    window.title.toLowerCase().includes(match.titleContains.toLowerCase());
}

/** A focus target is safe only when exactly one window has the trusted app identity. */
export function selectUniqueExpectedAppWindow(
  windows: WindowInfo[],
  app: Pick<AllowlistedApp, 'windowMatch'>,
): { window?: WindowInfo; matchCount: number } {
  const matches = windows.filter((window) => matchesExpectedAppWindow(window, app));
  return { window: matches.length === 1 ? matches[0] : undefined, matchCount: matches.length };
}

export class WindowsAppLauncherAdapter {
  constructor(
    private readonly windows: Pick<WindowsWindowManager, 'snapshot' | 'focusWindow' | 'waitForNewWindow' | 'closeWindow'> = new WindowsWindowManager(),
    private readonly listStartApps: StartMenuLookup = queryWindowsStartMenu,
  ) {}

  // Explicit allowlist of launchable applications
  private readonly allowlist: Map<string, AllowlistedApp> = new Map([
    [
      'notepad',
      {
        id: 'notepad',
        name: 'Notepad',
        executable: 'notepad.exe',
        processName: 'Notepad.exe',
        windowMatch: { processNames: ['notepad'], titleContains: 'Notepad' },
      },
    ],
    [
      'calc',
      {
        id: 'calc',
        name: 'Calculator',
        executable: 'calc.exe',
        processName: 'CalculatorApp.exe',
        windowMatch: { processNames: ['calculatorapp', 'calc'], titleContains: 'Calculator' },
      },
    ],
    [
      'mspaint',
      {
        id: 'mspaint',
        name: 'Paint',
        executable: 'mspaint.exe',
        processName: 'mspaint.exe',
        windowMatch: { processNames: ['mspaint'], titleContains: 'Paint' },
      },
    ],
    [
      'explorer',
      {
        id: 'explorer',
        name: 'File Explorer',
        executable: 'explorer.exe',
        processName: 'explorer.exe',
        windowMatch: { processNames: ['explorer'], titleContains: 'File Explorer' },
      },
    ],
    [
      'taskmgr',
      {
        id: 'taskmgr',
        name: 'Task Manager',
        executable: 'taskmgr.exe',
        processName: 'Taskmgr.exe',
        windowMatch: { processNames: ['taskmgr'], titleContains: 'Task Manager' },
      },
    ],
    [
      'cmd',
      {
        id: 'cmd',
        name: 'Command Prompt',
        executable: 'cmd.exe',
        processName: 'cmd.exe',
        windowMatch: { processNames: ['cmd'], titleContains: 'Command Prompt' },
      },
    ],
    [
      'powershell',
      {
        id: 'powershell',
        name: 'PowerShell',
        executable: 'powershell.exe',
        processName: 'powershell.exe',
        windowMatch: { processNames: ['powershell'], titleContains: 'Windows PowerShell' },
      },
    ],
  ]);

  /**
   * Returns list of allowlisted applications.
   */
  public getAllowlist(): AllowlistedApp[] {
    return Array.from(this.allowlist.values());
  }

  /**
   * Capability inventory for allowlisted apps plus, on Windows, unique Start-menu
   * names. This never launches an application and never claims UI automation works
   * for a discovered name.
   */
  public async inventory(signal?: AbortSignal): Promise<ExecutionResult> {
    const allowlisted = this.getAllowlist().map((app) => ({
      applicationId: app.id,
      name: app.name,
      installationStatus: process.platform === 'win32' ? 'allowlisted' : 'allowlisted-not-windows',
      officialApi: 'none',
      uiAutomation: 'foreground-only-if-accessible',
      supportedOperations: ['app:launch'],
      requiredPermission: 'app:launch:execute',
      risk: 'MEDIUM',
      verificationMethod: 'new-window snapshot after launch',
      limitations: 'Launch acknowledgement is not proof the user-visible document was saved.',
      testStatus: app.id === 'notepad' ? 'automated-partial; interactive-laptop-acceptance-required' : 'allowlisted-unverified-on-target-hardware',
    }));
    let discovered: Array<{ applicationId: string; name: string; installationStatus: string; supportedOperations: string[]; risk: string; testStatus: string; limitations: string }> = [];
    if (process.platform === 'win32') {
      try {
        const script = [
          '$ErrorActionPreference = "Stop"',
          'Get-StartApps | Select-Object -First 80 Name, AppID | ConvertTo-Json -Depth 3 -Compress',
        ].join('; ');
        const encoded = Buffer.from(script, 'utf16le').toString('base64');
        const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
          timeout: 8_000, maxBuffer: 256 * 1024, windowsHide: true, signal,
        });
        const parsed = stdout.trim() ? JSON.parse(stdout) as Array<{ Name: string; AppID: string }> | { Name: string; AppID: string } : [];
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        discovered = rows
          .filter((row) => typeof row?.Name === 'string' && typeof row?.AppID === 'string' && !this.isFinancialAppName(row.Name))
          .map((row) => ({
            applicationId: row.AppID,
            name: row.Name,
            installationStatus: 'start-menu',
            supportedOperations: ['app:launch', 'app:close', 'desktop:launch_and_type'],
            risk: 'MEDIUM',
            testStatus: 'discovered-untested',
            limitations: 'Opening/closing uses unique Start-menu discovery. Text entry requires trusted process identity and an accessible writable control; not every app supports it.',
          }));
      } catch (error) {
        return {
          success: true,
          outcome: VerificationOutcome.PARTIAL_SUCCESS,
          data: { allowlisted, discovered: [] },
          evidence: { startMenuInventory: false, error: error instanceof Error ? error.name : 'UnknownError' },
          error: 'Allowlisted inventory is available; Start-menu discovery failed.',
        };
      }
    }
    return {
      success: true,
      outcome: VerificationOutcome.VERIFIED_SUCCESS,
      data: { allowlisted, discovered, startMenuQueried: process.platform === 'win32' },
      evidence: {
        allowlistedCount: allowlisted.length,
        discoveredCount: discovered.length,
        startMenuQueried: process.platform === 'win32',
        financialAppsExcluded: true,
      },
    };
  }

  /**
   * Launches an allowlisted Windows application and captures evidence.
   */
  public async launchApp(appId: string, signal?: AbortSignal): Promise<ExecutionResult> {
    if (typeof appId !== 'string' || !appId.trim() || appId.trim().length > 120) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'Application name must contain 1–120 characters.', evidence: { requestedType: typeof appId, requestedLength: typeof appId === 'string' ? appId.length : undefined } };
    }
    const requestedName = appId.trim();
    if (this.isFinancialAppName(requestedName)) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'JARVIS policy excludes payment and financial applications from general-purpose control.', evidence: { requestedApp: requestedName, blockedByPolicy: true } };
    }
    const app = this.allowlist.get(requestedName.toLowerCase());
    if (!app) return this.launchDiscoveredStartMenuApp(requestedName, signal);

    try {
      if (signal?.aborted) {
        return {
          success: false,
          outcome: VerificationOutcome.UNCERTAIN,
          error: 'Application launch was interrupted before process creation',
          evidence: { app: app.id },
          interrupted: true,
        };
      }
      // Capture the current desktop once. Besides identifying new windows after
      // launch, this lets "open Notepad" bring an already-open, unambiguous window
      // forward instead of spawning a process that may hand off to an existing
      // singleton and then fail the new-PID verification.
      let knownWindows: WindowInfo[];
      try {
        knownWindows = await this.windows.snapshot(signal);
      } catch (error) {
        // Without a trustworthy baseline, JARVIS cannot know whether this app is
        // already open or safely identify a newly created window. Fail closed:
        // do not launch a duplicate or report an unverified action as success.
        return {
          success: false,
          outcome: VerificationOutcome.UNCERTAIN,
          error: 'JARVIS could not inspect the current Windows desktop, so it did not launch the application. Retry when window inspection is available.',
          failureKind: signal?.aborted ? 'cancelled' : 'unavailable',
          interrupted: signal?.aborted || undefined,
          evidence: {
            appId: app.id,
            operation: 'app:launch',
            desktopSnapshotAvailable: false,
            launchSkipped: true,
            errorType: error instanceof Error ? error.name : 'UnknownError',
          },
        };
      }
      const knownPids = new Set(knownWindows.map((window) => window.pid));
      const existingSelection = selectUniqueExpectedAppWindow(knownWindows, app);
      if (existingSelection.matchCount > 1) {
        return {
          success: true,
          outcome: VerificationOutcome.PARTIAL_SUCCESS,
          data: { appId: app.id, name: app.name, status: 'Already running; multiple matching windows found' },
          evidence: { reusedExistingWindow: false, ambiguousWindowCount: existingSelection.matchCount, focusAttempted: false, duplicateLaunchPrevented: true },
          error: 'Multiple existing windows match this application; JARVIS did not choose one or launch a duplicate.',
        };
      }
      if (existingSelection.window) {
        const existing = existingSelection.window;
        let focused = await this.windows.focusWindow({ pid: existing.pid }, signal);
        if (!focused.success && !signal?.aborted && existing.processName !== 'ApplicationFrameHost' && existing.title) {
          // Store (UWP) apps such as Calculator render inside an ApplicationFrameHost
          // frame; the app's own CoreWindow cannot take foreground directly. Focus the
          // frame with the same title — focusWindow still requires exactly one match
          // and verifies the foreground window afterwards.
          const framed = await this.windows.focusWindow({ processName: 'ApplicationFrameHost', titleContains: existing.title }, signal);
          if (framed.success) focused = framed;
        }
        if (!focused.success || focused.outcome !== VerificationOutcome.VERIFIED_SUCCESS) {
          return {
            ...focused,
            success: false,
            error: 'The application is already open, but JARVIS could not verify that its existing window was brought forward. ' + (focused.error || ''),
            evidence: { ...focused.evidence, appId: app.id, reusedExistingWindow: true },
          };
        }
        return {
          success: true,
          outcome: VerificationOutcome.VERIFIED_SUCCESS,
          data: { appId: app.id, name: app.name, pid: existing.pid, status: 'Already running; existing window focused', windowPid: existing.pid, windowProcess: existing.processName, windowTitle: existing.title },
          evidence: { appId: app.id, pid: existing.pid, processName: existing.processName, existingWindowDetected: true, reusedExistingWindow: true, mechanism: 'unique existing window snapshot and verified foreground focus', timestamp: Date.now() },
        };
      }

      // Spawn process detached, WITHOUT shell: true (preventing shell injection attacks)
      const child = spawn(app.executable, [], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        signal,
      });

      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();

      const pid = child.pid;
      if (!pid) {
        return {
          success: false,
          outcome: VerificationOutcome.VERIFIED_FAILURE,
          error: 'Failed to obtain process ID after spawn',
          evidence: { app: app.id },
        };
      }

      // Verification step: prefer a real window that appeared after the launch.
      const appWindow = await this.waitForAppWindow(app, knownPids, signal);
      if (appWindow) {
        return {
          success: true,
          outcome: VerificationOutcome.VERIFIED_SUCCESS,
          data: { appId: app.id, name: app.name, pid, status: 'Running', windowPid: appWindow.pid, windowProcess: appWindow.processName, windowTitle: appWindow.title },
          evidence: { pid, processName: app.processName, newWindowDetected: true, windowPid: appWindow.pid, mechanism: 'window snapshot before/after launch', timestamp: Date.now() },
        };
      }
      // The app may reuse an already-open process/window. Only focus when exactly
      // one trusted window matches this allowlisted app identity.
      if (app.windowMatch) {
        try {
          const selection = selectUniqueExpectedAppWindow(await this.windows.snapshot(signal), app);
          if (selection.window) {
            const existingWindow = selection.window;
            const focused = await this.windows.focusWindow({ pid: existingWindow.pid }, signal);
            if (focused.success && focused.outcome === VerificationOutcome.VERIFIED_SUCCESS) {
              return {
                success: true,
                outcome: VerificationOutcome.VERIFIED_SUCCESS,
                data: {
                  appId: app.id,
                  name: app.name,
                  pid: existingWindow.pid,
                  status: 'Existing application window focused',
                  windowTitle: existingWindow.title,
                },
                evidence: {
                  existingWindowReused: true,
                  windowPid: existingWindow.pid,
                  windowProcess: existingWindow.processName,
                  mechanism: 'unique trusted app-window match + verified foreground focus',
                },
              };
            }
          } else if (selection.matchCount > 1) {
            return {
              success: true,
              outcome: VerificationOutcome.PARTIAL_SUCCESS,
              data: { appId: app.id, name: app.name, status: 'Launch requested; multiple existing windows matched' },
              evidence: { existingWindowReused: true, ambiguousWindowCount: selection.matchCount, focusAttempted: false },
              error: 'Multiple existing windows match this application; JARVIS did not choose one to focus.',
            };
          }
        } catch {
          // A failed snapshot/focus must not be treated as launch verification.
        }
      }

      // No uniquely verified usable window: a process check alone cannot prove
      // that the user-visible application is ready for input.
      await delay(300, undefined, { signal });
      const isRunning = await this.verifyProcessRunning(app.processName, pid, signal);

      if (isRunning) {
        return {
          success: true,
          outcome: VerificationOutcome.PARTIAL_SUCCESS,
          data: {
            appId: app.id,
            name: app.name,
            pid,
            status: 'Running',
          },
          evidence: {
            pid,
            processName: app.processName,
            verifiedViaTasklist: true,
            timestamp: Date.now(),
          },
        };
      } else {
        return {
          success: true,
          outcome: VerificationOutcome.PARTIAL_SUCCESS,
          data: {
            appId: app.id,
            pid,
            status: 'Spawned, but background process name differed or window was delayed',
          },
          evidence: { pid, processName: app.processName, verified: false },
        };
      }
    } catch (err: unknown) {
      if (signal?.aborted) {
        return {
          success: false,
          outcome: VerificationOutcome.UNCERTAIN,
          error: 'Application launch was interrupted; its final state requires reconciliation',
          evidence: { app: app.id },
          interrupted: true,
        };
      }
      return {
        success: false,
        outcome: VerificationOutcome.VERIFIED_FAILURE,
        error: 'Application launch failed; no verified success is reported.',
        evidence: { app: app.id, errorType: err instanceof Error ? err.name : 'UnknownError' },
      };
    }
  }

  /** Resolves any uniquely installed Start-menu application and closes its exact window gracefully. */
  public async closeApp(appName: string, signal?: AbortSignal): Promise<ExecutionResult> {
    if (typeof appName !== 'string' || !appName.trim() || appName.trim().length > 120 || !/^[A-Za-z0-9][A-Za-z0-9 ._+()\-]{0,79}$/.test(appName.trim())) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'Application name must contain 1–80 plain characters.', evidence: { operation: 'app:close', inputValidated: false } };
    }
    const query = appName.trim();
    if (this.isFinancialAppName(query)) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'JARVIS policy excludes payment and financial applications from general-purpose control.', evidence: { requestedApp: query, blockedByPolicy: true } };
    }
    try {
      const discovered = (await this.listStartApps(query)).filter((app) => !this.isFinancialAppName(app.Name));
      const exact = discovered.filter((app) => app.Name.toLowerCase() === query.toLowerCase());
      const matches = exact.length ? exact : discovered;
      if (matches.length > 1) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: `Multiple installed applications matched "${query}". Name the exact application so JARVIS does not close the wrong one.`, evidence: { operation: 'app:close', matches: matches.length, candidates: matches.map((app) => app.Name) } };
      }

      const windows = await this.windows.snapshot(signal);
      let candidates: WindowInfo[];
      if (matches.length === 1) {
        const selected = matches[0];
        const expectedIdentity = this.allowlist.get(selected.Name.toLowerCase())?.windowMatch
          ?? discoveredWindowIdentity(selected.Name)
          ?? appIdProcessIdentity(selected.AppID)
          ?? await this.packagedAppIdentity(selected.AppID, signal);
        candidates = expectedIdentity
          ? windows.filter((window) => matchesExpectedAppWindow(window, { windowMatch: expectedIdentity }))
          : windows.filter((window) =>
            window.processName.toLowerCase().replace(/\.exe$/i, '') === query.toLowerCase() ||
            window.title.toLowerCase().includes(query.toLowerCase()));
      } else {
        candidates = windows.filter((window) =>
          window.processName.toLowerCase().replace(/\.exe$/i, '') === query.toLowerCase() ||
          window.title.toLowerCase().includes(query.toLowerCase()));
      }
      if (candidates.length === 0) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: `No uniquely identifiable open window was found for "${query}".`, evidence: { operation: 'app:close', installedAppMatched: matches.length === 1, windowMatches: 0 } };
      }
      if (candidates.length > 1) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: `Multiple open windows matched "${query}". Name the window more precisely so JARVIS does not close the wrong one.`, evidence: { operation: 'app:close', windowMatches: candidates.length, candidates: candidates.slice(0, 8).map((window) => `${window.processName}: ${window.title}`) } };
      }
      return await this.windows.closeWindow({ pid: candidates[0].pid }, signal);
    } catch (error) {
      return {
        success: false,
        outcome: signal?.aborted ? VerificationOutcome.UNCERTAIN : VerificationOutcome.VERIFIED_FAILURE,
        error: signal?.aborted ? 'Application close was interrupted; check whether its window remains open before retrying.' : 'JARVIS could not safely resolve the installed application and did not report it closed.',
        evidence: { operation: 'app:close', errorType: error instanceof Error ? error.name : 'UnknownError' },
        interrupted: Boolean(signal?.aborted),
      };
    }
  }

  /** Wait for a window of this app that did not exist before the launch. */
  private async waitForAppWindow(app: AllowlistedApp, knownPids: ReadonlySet<number>, signal?: AbortSignal): Promise<WindowInfo | undefined> {
    const match = app.windowMatch;
    if (!match) return undefined;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) return undefined;
      let windows: WindowInfo[];
      try { windows = await this.windows.snapshot(signal); } catch { return undefined; }
      const found = windows.find((window) =>
        !knownPids.has(window.pid) && matchesExpectedAppWindow(window, app));
      if (found) return found;
      await delay(400, undefined, { signal }).catch(() => undefined);
    }
    return undefined;
  }

  private isFinancialAppName(name: string): boolean {
    return isPaymentTarget(name);
  }

  private async launchDiscoveredStartMenuApp(query: string, signal?: AbortSignal): Promise<ExecutionResult> {
    try {
      if (signal?.aborted) throw new Error('Application launch was cancelled.');
      const candidates = (await this.listStartApps(query)).filter((candidate) => !this.isFinancialAppName(candidate.Name));
      const exact = candidates.filter((candidate) => candidate.Name.toLowerCase() === query.toLowerCase());
      const matches = exact.length ? exact : candidates;
      if (matches.length === 0) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: "No installed Start menu application matched '" + query + "'.", evidence: { query, discovery: 'Get-StartApps', matches: 0 } };
      }
      if (matches.length !== 1) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: "Multiple applications matched '" + query + "'. Ask for the exact app name.", evidence: { query, candidates: matches.map((candidate) => candidate.Name) } };
      }
      const selected = matches[0];
      let knownWindows: WindowInfo[] = [];
      let initialSnapshotVerified = false;
      try {
        knownWindows = await this.windows.snapshot(signal);
        initialSnapshotVerified = true;
      } catch { /* do not launch a known app when existing-window state is unknown */ }
      const knownPids = new Set(knownWindows.map((window) => window.pid));
      const expectedIdentity = discoveredWindowIdentity(selected.Name)
        ?? appIdProcessIdentity(selected.AppID)
        ?? await this.packagedAppIdentity(selected.AppID, signal);
      if (expectedIdentity && !initialSnapshotVerified) {
        return {
          success: false,
          outcome: VerificationOutcome.UNCERTAIN,
          error: 'JARVIS could not inspect existing windows, so it did not launch the discovered application.',
          evidence: { appId: selected.AppID, existingWindowStateKnown: false, launchPrevented: true },
        };
      }
      if (expectedIdentity) {
        const existing = selectUniqueExpectedAppWindow(knownWindows, { windowMatch: expectedIdentity });
        if (existing.matchCount > 1) {
          return {
            success: true,
            outcome: VerificationOutcome.PARTIAL_SUCCESS,
            data: { name: selected.Name, appId: selected.AppID, status: 'Already running; multiple matching windows found' },
            evidence: { existingWindowDetected: true, ambiguousWindowCount: existing.matchCount, focusAttempted: false, duplicateLaunchPrevented: true },
            error: 'Multiple existing windows match this application; JARVIS did not choose one or launch a duplicate.',
          };
        }
        if (existing.window) {
          const focused = await this.windows.focusWindow({ pid: existing.window.pid }, signal);
          if (!focused.success || focused.outcome !== VerificationOutcome.VERIFIED_SUCCESS) {
            return {
              ...focused,
              success: false,
              outcome: VerificationOutcome.PARTIAL_SUCCESS,
              error: 'The application is already open, but JARVIS could not verify its existing window was brought forward.',
              evidence: { ...focused.evidence, existingWindowDetected: true, reusedExistingWindow: true },
            };
          }
          return {
            success: true,
            outcome: VerificationOutcome.VERIFIED_SUCCESS,
            data: { name: selected.Name, appId: selected.AppID, status: 'Already running; existing window focused', windowPid: existing.window.pid, windowProcess: existing.window.processName, windowTitle: existing.window.title },
            evidence: { existingWindowDetected: true, reusedExistingWindow: true, foregroundFocusVerified: true },
          };
        }
      }
      await execFileAsync('explorer.exe', ['shell:AppsFolder\\' + selected.AppID], {
        timeout: 8_000, windowsHide: true, signal,
      });
      let newWindow: WindowInfo | undefined;
      if (expectedIdentity) {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline && !signal?.aborted) {
          try {
            const windows = await this.windows.snapshot(signal);
            const freshWindows = windows.filter((window) =>
              !knownPids.has(window.pid) &&
              matchesExpectedAppWindow(window, { windowMatch: expectedIdentity }));
            const selection = selectUniqueExpectedAppWindow(freshWindows, { windowMatch: expectedIdentity });
            if (selection.matchCount > 1) {
              return {
                success: true,
                outcome: VerificationOutcome.PARTIAL_SUCCESS,
                data: { name: selected.Name, appId: selected.AppID, status: 'Launch requested; multiple matching windows appeared' },
                evidence: { newWindowDetected: true, ambiguousWindowCount: selection.matchCount, focusAttempted: false },
                error: 'Multiple new windows match this application; JARVIS cannot safely identify a single target.',
              };
            }
            newWindow = selection.window;
          } catch { newWindow = undefined; }
          if (newWindow) break;
          await delay(400, undefined, { signal }).catch(() => undefined);
        }
      } else {
        try { newWindow = await this.windows.waitForNewWindow(knownPids, undefined, 8_000, signal); } catch { newWindow = undefined; }
      }
      return discoveredLaunchResult(selected, newWindow, expectedIdentity);
    } catch (error) {
      return {
        success: false,
        outcome: signal?.aborted ? VerificationOutcome.UNCERTAIN : VerificationOutcome.VERIFIED_FAILURE,
        error: signal?.aborted
          ? 'Application launch was interrupted; reconcile the target state before retrying.'
          : 'Start-menu application launch failed; no verified success is reported.',
        evidence: { query, discovery: 'Get-StartApps', errorType: error instanceof Error ? error.name : 'UnknownError' },
        interrupted: signal?.aborted,
      };
    }
  }

  /**
   * Resolve a packaged app's executable from its installed AppxManifest. The
   * AUMID is validated against a strict pattern before it reaches PowerShell.
   * Any failure leaves the launch unverified (partial) rather than guessing.
   */
  private async packagedAppIdentity(appId: string, signal?: AbortSignal): Promise<{ processNames: string[] } | undefined> {
    const match = PACKAGED_APP_ID.exec(appId);
    if (!match || process.platform !== 'win32' || signal?.aborted) return undefined;
    const script = [
      '$ErrorActionPreference = "Stop"',
      "$p = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq '" + match[1] + "' } | Select-Object -First 1",
      'if (-not $p) { return }',
      "[xml]$m = Get-Content -LiteralPath (Join-Path $p.InstallLocation 'AppxManifest.xml') -Raw",
      "$a = @($m.Package.Applications.Application) | Where-Object { $_.Id -eq '" + match[2] + "' } | Select-Object -First 1",
      'if ($a) { [string]$a.Executable }',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        timeout: 6_000, maxBuffer: 16 * 1024, windowsHide: true, signal,
      });
      return processIdentityFromExecutable(stdout.trim().split(/\r?\n/)[0] ?? '');
    } catch {
      return undefined;
    }
  }

  private async verifyProcessRunning(processName: string, pid?: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('tasklist.exe', [
        '/FO',
        'CSV',
        '/NH',
        '/FI',
        `PID eq ${pid}`,
      ], { signal });
      return stdout.includes(String(pid));
    } catch {
      return false;
    }
  }
}
