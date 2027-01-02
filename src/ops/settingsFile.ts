/** Atomic replacement of a settings file that holds secrets, without changing who may read it. */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeDurably } from './rotationMarker.js';

// .NET classes only: they work whatever module path the calling shell has set. Paths come from the environment.
const COPY_ACCESS = `$ErrorActionPreference = 'Stop'
$rules = (New-Object Security.AccessControl.FileSecurity($env:JARVIS_ACL_FROM, 'Access')).GetSecurityDescriptorSddlForm('Access')
$security = New-Object Security.AccessControl.FileSecurity
$security.SetSecurityDescriptorSddlForm($rules, 'Access')
[IO.File]::SetAccessControl($env:JARVIS_ACL_TO, $security)`;

function copyWindowsAccess(from: string, to: string): void {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  try {
    // A minimal environment: this process holds the owner token in its own.
    execFileSync(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', COPY_ACCESS],
      { env: { SystemRoot: root, JARVIS_ACL_FROM: resolve(from), JARVIS_ACL_TO: resolve(to) }, stdio: 'ignore', timeout: 120_000, windowsHide: true });
  } catch { throw new Error(`The access rules of ${from} could not be kept, so the file was not changed.`); }
}

/**
 * Replaces the file. On Windows a new file takes its access rules from the folder, which would undo the owner-only rules
 * set by deploy/local/install.ps1; they are copied to the replacement while it is still empty.
 */
export function replaceSettingsFile(path: string, content: string): void {
  writeDurably(path, content, (temporary) => { if (process.platform === 'win32' && existsSync(path)) copyWindowsAccess(path, temporary); });
}
