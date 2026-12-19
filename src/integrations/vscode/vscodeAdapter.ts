/**
 * Visual Studio Code application adapter.
 *
 * Uses VS Code's own command-line interface (the semantic, supported path)
 * instead of clicking through the UI:
 * - vscode:status / vscode:list_extensions: read-only;
 * - vscode:open_folder: open a connected repository;
 * - vscode:open_file: open a file of a connected repository at a line/column.
 *
 * Paths come only from the developer assistant's connected repositories, are
 * resolved inside them, and secret files (.env, keys, credentials) are refused,
 * exactly as dev:read does. After an open, JARVIS checks the VS Code window
 * titles to confirm the file or folder is actually showing; when that cannot be
 * confirmed the result says so instead of claiming success.
 */
import { basename } from 'node:path';
import { ExecutionResult, VerificationOutcome } from '../../core/types.js';
import { RepoConnection, isDeniedRepoPath, resolveInsideRepo } from '../../developer/repoRegistry.js';
import type { IntegrationAdapter, IntegrationStatus } from '../types.js';
import { CliRunner, VsCodeInstall, createCliRunner, findVsCode } from './vscodeCli.js';

export const VSCODE_OPERATIONS = ['vscode:status', 'vscode:list_extensions', 'vscode:open_folder', 'vscode:open_file'] as const;

export interface VsCodeAdapterOptions {
  /** Resolve a connected repository with the read scope (throws with an owner-readable message). */
  requireRepo(name: string): RepoConnection;
  /** Titles of open VS Code windows (used only to confirm an open). */
  windowTitles(signal?: AbortSignal): Promise<string[]>;
  /** Tests replace discovery and the CLI. */
  install?: () => VsCodeInstall | undefined;
  runner?: (install: VsCodeInstall) => CliRunner;
  /** How long to wait for the window to show the opened item. Default 8 s. */
  confirmTimeoutMs?: number;
  pollMs?: number;
}

const CLI_TIMEOUT_MS = 20_000;
const fail = (operation: string, error: string, failureKind: ExecutionResult['failureKind'] = 'unsupported', extra: Record<string, unknown> = {}): ExecutionResult => ({
  success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error, failureKind, evidence: { integration: 'vscode', operation, ...extra },
});

function positive(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) throw new Error(`${field} must be a whole number from 1 to ${max}.`);
  return value as number;
}

/** VS Code's default title is "<file> - <folder> - Visual Studio Code" (a leading "●" marks unsaved changes). */
export function titleShows(title: string, item: string): boolean {
  const parts = title.replace(/^[●•]\s*/, '').split(' - ').map((part) => part.trim().toLowerCase());
  return parts.includes(item.toLowerCase());
}

export class VsCodeAdapter implements IntegrationAdapter {
  public readonly id = 'vscode';
  private cached?: { install?: VsCodeInstall; runner?: CliRunner; version?: string; at: number };

  constructor(private readonly options: VsCodeAdapterOptions) {}

  private locate(): { install?: VsCodeInstall; runner?: CliRunner } {
    if (this.cached && Date.now() - this.cached.at < 60_000) return this.cached;
    const install = (this.options.install ?? (() => findVsCode()))();
    this.cached = { install, runner: install ? (this.options.runner ?? createCliRunner)(install) : undefined, at: Date.now() };
    return this.cached;
  }

  async status(signal?: AbortSignal): Promise<IntegrationStatus> {
    const checkedAt = Date.now();
    if (process.platform !== 'win32' && !this.options.install) return { state: 'not_configured', detail: 'The VS Code adapter currently supports Windows only.', checkedAt };
    const { install, runner } = this.locate();
    if (!install || !runner) return { state: 'not_configured', detail: 'Visual Studio Code was not found. Install it, or set JARVIS_VSCODE_HOME to its install folder.', checkedAt };
    try {
      const version = (await runner(['--version'], { timeoutMs: 10_000, signal })).split(/\r?\n/)[0]?.trim();
      if (!version || !/^\d+\.\d+/.test(version)) return { state: 'error', detail: 'The VS Code command line did not report a version.', checkedAt };
      if (this.cached) this.cached.version = version;
      return { state: 'connected', detail: `Visual Studio Code ${version} (command line verified)`, checkedAt };
    } catch {
      return { state: 'error', detail: 'The VS Code command line did not respond.', checkedAt };
    }
  }

  async execute(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<ExecutionResult> {
    if (operation === 'vscode:status') {
      const status = await this.status(signal);
      return status.state === 'connected'
        ? { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { ...status }, evidence: { integration: 'vscode', operation, mechanism: 'code --version' } }
        : fail(operation, status.detail, 'unavailable', { state: status.state });
    }
    const { install, runner } = this.locate();
    if (!install || !runner) return fail(operation, 'Visual Studio Code was not found on this computer.', 'unavailable');

    if (operation === 'vscode:list_extensions') {
      try {
        const lines = (await runner(['--list-extensions', '--show-versions'], { timeoutMs: CLI_TIMEOUT_MS, signal })).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+@[\w.+-]+$/.test(l));
        const extensions = lines.slice(0, 500).map((line) => { const at = line.lastIndexOf('@'); return { id: line.slice(0, at), version: line.slice(at + 1) }; });
        return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { extensions, count: extensions.length }, evidence: { integration: 'vscode', operation, mechanism: 'code --list-extensions' } };
      } catch (error) {
        return fail(operation, 'The VS Code command line failed to list extensions.', signal?.aborted ? 'cancelled' : 'unavailable');
      }
    }

    if (operation !== 'vscode:open_folder' && operation !== 'vscode:open_file') return fail(operation, 'Unsupported VS Code operation.');

    let repo: RepoConnection;
    let args: string[];
    let expected: string;
    let opened: Record<string, unknown>;
    try {
      if (typeof parameters.repo !== 'string' || !parameters.repo.trim()) throw new Error('Name the connected repository to open.');
      repo = this.options.requireRepo(parameters.repo.trim());
      if (operation === 'vscode:open_folder') {
        args = [repo.path];
        expected = basename(repo.path);
        opened = { repo: repo.name };
      } else {
        if (typeof parameters.path !== 'string' || !parameters.path.trim()) throw new Error('Name the file to open, relative to the repository.');
        const { absolute, relative } = resolveInsideRepo(repo, parameters.path);
        if (relative === '.' ) throw new Error('Name a file, not the repository root.');
        if (isDeniedRepoPath(relative)) throw new Error('JARVIS does not open secret or credential files.');
        const line = positive(parameters.line, 'line', 1_000_000);
        const column = positive(parameters.column, 'column', 10_000);
        if (column !== undefined && line === undefined) throw new Error('A column needs a line.');
        // Passing the folder first makes VS Code use (or open) the window for this repository.
        args = [repo.path, '--goto', absolute + (line ? `:${line}${column ? `:${column}` : ''}` : '')];
        expected = basename(absolute);
        opened = { repo: repo.name, path: relative, ...(line ? { line } : {}), ...(column ? { column } : {}) };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 200) : 'Invalid request.';
      return fail(operation, message, /secret|credential|outside/i.test(message) ? 'blocked' : 'unsupported', { inputValidated: false });
    }

    try {
      await runner(args, { timeoutMs: CLI_TIMEOUT_MS, signal });
    } catch {
      if (signal?.aborted) return { ...fail(operation, 'Cancelled.', 'cancelled'), interrupted: true };
      // VS Code may still have received the request before the CLI failed.
      return { success: false, outcome: VerificationOutcome.UNCERTAIN, error: 'The VS Code command line failed; check whether VS Code opened it.', failureKind: 'unavailable', data: opened, evidence: { integration: 'vscode', operation } };
    }

    const confirmed = await this.waitForTitle(expected, signal);
    if (confirmed) {
      return {
        success: true,
        outcome: VerificationOutcome.VERIFIED_SUCCESS,
        data: { ...opened, window: confirmed },
        evidence: { integration: 'vscode', operation, mechanism: 'VS Code CLI + window-title confirmation', ...(opened.line ? { cursorLineVerified: false } : {}) },
      };
    }
    return {
      success: true,
      outcome: VerificationOutcome.PARTIAL_SUCCESS,
      data: opened,
      evidence: { integration: 'vscode', operation, mechanism: 'VS Code CLI', windowConfirmed: false, note: 'VS Code accepted the request, but no VS Code window title showed it yet (a custom window.title setting also prevents this check).' },
    };
  }

  private async waitForTitle(item: string, signal?: AbortSignal): Promise<string | undefined> {
    const deadline = Date.now() + (this.options.confirmTimeoutMs ?? 8_000);
    const poll = this.options.pollMs ?? 400;
    while (!signal?.aborted) {
      try {
        const hit = (await this.options.windowTitles(signal)).find((title) => titleShows(title, item));
        if (hit) return hit;
      } catch { /* window listing is best effort */ }
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, poll));
    }
    return undefined;
  }

  async close(): Promise<void> {
    // Nothing persistent: the CLI exits after each call, and VS Code itself belongs to the owner.
  }
}

/** PowerShell (run in the persistent host) listing the titles of top-level VS Code windows via UI Automation. */
export const VSCODE_WINDOW_TITLES_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
  '$ids = @(Get-Process -Name Code -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })',
  '$titles = New-Object System.Collections.Generic.List[string]',
  'if ($ids.Count -gt 0) { $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition); foreach ($w in $wins) { try { if ($ids -contains $w.Current.ProcessId) { $titles.Add([string]$w.Current.Name) } } catch { } } }',
  'ConvertTo-Json -InputObject $titles.ToArray() -Compress',
].join('; ');

export function parseTitles(output: string): string[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((t): t is string => typeof t === 'string');
}
