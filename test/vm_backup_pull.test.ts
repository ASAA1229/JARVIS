/** X-12: the off-VM copy script, with stand-ins for ssh and scp (no network, no VM). The VM side is tested by deploy/oracle/backup/test.sh. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const available = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
/** PowerShell wraps error text at the console width and colours it; compare without either. */
const says = (stderr: string, text: string) => assert.ok(stderr.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '').includes(text.replace(/\s+/g, '')), stderr);
const stampOf = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/[-:]|\.\d+/g, '');

test('off-VM copy: verifies, keeps a bounded history, and fails on a damaged, stale or oddly named backup', { skip: available ? false : 'PowerShell is not installed' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-pull-'));
  try {
    const vm = join(root, 'vm');
    const destination = join(root, 'copies');
    mkdirSync(vm);
    writeFileSync(join(root, 'remote.mjs'), `
      import { copyFileSync, readFileSync } from 'node:fs';
      import { basename, join } from 'node:path';
      const [tool, ...args] = process.argv.slice(2);
      if (!args.includes('StrictHostKeyChecking=yes')) process.exit(9);
      if (tool === 'ssh') process.stdout.write(readFileSync(join(process.env.FAKE_VM, basename(args.at(-1).split(' ')[1]))));
      else copyFileSync(join(process.env.FAKE_VM, basename(args.at(-2))), args.at(-1));`);
    const tool = (name: string) => {
      const path = join(root, process.platform === 'win32' ? `${name}.cmd` : name);
      writeFileSync(path, process.platform === 'win32' ? `@"${process.execPath}" "${join(root, 'remote.mjs')}" ${name} %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'remote.mjs')}" ${name} "$@"\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const ssh = tool('ssh');
    const scp = tool('scp');
    const publish = (name: string, content: string, sha = createHash('sha256').update(content).digest('hex')) => {
      if (/^jarvis-vm-/.test(name)) writeFileSync(join(vm, name), content);
      writeFileSync(join(vm, 'latest.sha256'), `${sha}  ${name}\n`);
      return name;
    };
    const pull = (...extra: string[]) => spawnSync(shell, ['-NoProfile', ...(process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', resolve('deploy/oracle/backup/pull-vm-backup.ps1'),
      '-SshHost', 'ubuntu@vm.example', '-Destination', destination, '-Keep', '2', '-SshCommand', ssh, '-ScpCommand', scp, ...extra], { encoding: 'utf8', env: { ...process.env, FAKE_VM: vm } });
    const copies = () => readdirSync(destination).sort();

    const first = publish(`jarvis-vm-${stampOf(3)}.tgz`, 'first');
    const ok = pull();
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^OK jarvis-vm-.* 3 hours old, checksum verified/);
    assert.equal(readFileSync(join(destination, first), 'utf8'), 'first');
    assert.equal(pull().status, 0, 'running again is harmless');
    writeFileSync(join(destination, 'owner-notes.txt'), 'not ours');

    publish(`jarvis-vm-${stampOf(2)}.tgz`, 'damaged on the way', '0'.repeat(64));
    says(pull().stderr, 'does not match');
    assert.deepEqual(copies(), [first, `${first}.sha256`, 'owner-notes.txt'], 'a damaged copy is not kept');

    const second = publish(`jarvis-vm-${stampOf(2)}.tgz`, 'second');
    const third = publish(`jarvis-vm-${stampOf(1)}.tgz`, 'third');
    publish(second, 'second'); assert.equal(pull().status, 0);
    publish(third, 'third'); assert.equal(pull().status, 0);
    assert.deepEqual(copies(), [second, `${second}.sha256`, third, `${third}.sha256`, 'owner-notes.txt'], 'the oldest backup went, other files stay');

    for (const name of ['../escape.tgz', 'jarvis-vm-1.tgz', '']) {
      publish(name, 'x');
      const refused = pull();
      assert.notEqual(refused.status, 0);
      says(refused.stderr, 'unexpected backup name');
    }
    publish(`jarvis-vm-${stampOf(30)}.tgz`, 'old');
    const stale = pull();
    assert.notEqual(stale.status, 0);
    says(stale.stderr, 'hours old');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
