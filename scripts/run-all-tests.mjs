// Runs the root suite and the VS Code extension suite as two independent runs (JRV-D10 / JRV-T05).
// Neither run is skipped when the other fails; the exit code is non-zero if either failed.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (label, args) => {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(npm, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  return r.status === 0;
};

const results = { root: run('root tests (npm test)', ['test']) };
if (!existsSync('vscode-extension/node_modules')) {
  console.error('vscode-extension/node_modules is missing: run "npm --prefix vscode-extension install" first. Extension tests NOT run.');
  results.extension = false;
} else {
  results.extension = run('VS Code extension tests (npm --prefix vscode-extension test)', ['--prefix', 'vscode-extension', 'test']);
}
console.log(`\nroot: ${results.root ? 'PASS' : 'FAIL'}  extension: ${results.extension ? 'PASS' : 'FAIL'}`);
process.exit(results.root && results.extension ? 0 : 1);
