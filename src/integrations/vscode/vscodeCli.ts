/**
 * Locate and run the Visual Studio Code command-line interface without a shell.
 *
 * `code` on Windows is a .cmd file; Node refuses to run .cmd files without a
 * shell, and a shell would parse file names. VS Code's code.cmd only sets
 * ELECTRON_RUN_AS_NODE=1 and runs `Code.exe <version-folder>\resources\app\out\cli.js`,
 * so JARVIS reads code.cmd to find cli.js (the version folder changes on every
 * update) and calls Code.exe directly with a fixed argument array.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

export interface VsCodeInstall {
  /** Install folder containing Code.exe. */
  home: string;
  exe: string;
  cli: string;
}

/** Extract cli.js (relative to the install folder) from the contents of bin\code.cmd. */
export function parseCodeCmd(text: string): string | undefined {
  const match = text.match(/"%~dp0\.\.\\([^"]*?cli\.js)"/i);
  if (!match) return undefined;
  const relative = match[1];
  // Only a plain relative path inside the install folder is acceptable.
  if (relative.includes('..') || /^[a-z]:/i.test(relative) || relative.startsWith('\\')) return undefined;
  return relative;
}

/** Candidate install folders, most specific first. */
export function candidateHomes(env: NodeJS.ProcessEnv): string[] {
  const homes: string[] = [];
  if (env.JARVIS_VSCODE_HOME) homes.push(env.JARVIS_VSCODE_HOME);
  if (env.LOCALAPPDATA) homes.push(join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'));
  if (env.ProgramFiles) homes.push(join(env.ProgramFiles, 'Microsoft VS Code'));
  if (env['ProgramFiles(x86)']) homes.push(join(env['ProgramFiles(x86)']!, 'Microsoft VS Code'));
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (entry && /[\\/]bin[\\/]?$/i.test(entry) && /code/i.test(entry)) homes.push(dirname(entry.replace(/[\\/]+$/, '')));
  }
  return [...new Set(homes)];
}

export function findVsCode(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): VsCodeInstall | undefined {
  for (const home of candidateHomes(env)) {
    const exe = join(home, 'Code.exe');
    const cmd = join(home, 'bin', 'code.cmd');
    if (!exists(exe) || !exists(cmd)) continue;
    let relative: string | undefined;
    try { relative = parseCodeCmd(read(cmd)); } catch { continue; }
    if (!relative) continue;
    const cli = join(home, relative);
    if (exists(cli)) return { home, exe, cli };
  }
  return undefined;
}

export type CliRunner = (args: string[], options: { timeoutMs: number; signal?: AbortSignal }) => Promise<string>;

/** Runs the CLI with a fixed argument array; no shell is involved. */
export function createCliRunner(install: VsCodeInstall): CliRunner {
  return (args, options) => new Promise<string>((resolve, reject) => {
    execFile(install.exe, [install.cli, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' },
      timeout: options.timeoutMs,
      signal: options.signal,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}
