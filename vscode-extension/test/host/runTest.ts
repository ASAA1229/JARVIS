// Launches a real VS Code extension host with @vscode/test-electron (JRV-D10 / JRV-T05). Run: npm run test:host
// Set VSCODE_EXECUTABLE_PATH to reuse an installed Code.exe instead of downloading a build.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-host-test-'));
  const workspace = join(root, 'workspace');
  cpSync(resolve(__dirname, '..', '..', '..', 'test', 'host', 'workspace'), workspace, { recursive: true });
  try {
    await runTests({
      vscodeExecutablePath: process.env['VSCODE_EXECUTABLE_PATH'] || undefined,
      extensionDevelopmentPath: resolve(__dirname, '..', '..', '..'),
      extensionTestsPath: resolve(__dirname, 'suite', 'index'),
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--user-data-dir', join(root, 'user'), '--extensions-dir', join(root, 'ext')],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error('Extension host tests failed:', error); process.exit(1); });
