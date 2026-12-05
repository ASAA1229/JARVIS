import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerificationOutcome } from '../src/core/types.js';
import { WindowsWindowManager } from '../src/adapters/windowsWindows.js';

const notepad = { Id: 4100, ProcessName: 'Notepad', MainWindowTitle: "owner's notes - Notepad" };
const output = (windows: typeof notepad[]) => JSON.stringify(windows);

test('window close sends WM_CLOSE to the unique process-and-title match and verifies closure', async () => {
  let closed = false;
  const scripts: string[] = [];
  const manager = new WindowsWindowManager(async (script) => {
    scripts.push(script);
    if (script.includes('[JarvisCloseWindow]::PostMessage')) {
      assert.match(script, /PostMessage\(\$handle, 0x0010/);
      assert.match(script, /owner''s notes - Notepad/);
      closed = true;
      return 'CLOSE_REQUESTED';
    }
    return output(closed ? [] : [notepad]);
  });

  const result = await manager.closeWindow({ processName: 'notepad' });
  assert.equal(result.success, true);
  assert.equal(result.outcome, VerificationOutcome.VERIFIED_SUCCESS);
  assert.equal((result.data as { status: string }).status, 'Window closed');
  assert.equal(scripts.filter((script) => script.includes('[JarvisCloseWindow]::PostMessage')).length, 1);
});

test('ambiguous matches are refused without sending WM_CLOSE', async () => {
  let closeAttempted = false;
  const manager = new WindowsWindowManager(async (script) => {
    if (script.includes('[JarvisCloseWindow]::PostMessage')) closeAttempted = true;
    return output([
      notepad,
      { ...notepad, Id: 4101, MainWindowTitle: 'draft - Notepad' },
    ]);
  });

  const result = await manager.closeWindow({ processName: 'notepad' });
  assert.equal(result.success, false);
  assert.equal(result.outcome, VerificationOutcome.VERIFIED_FAILURE);
  assert.match(result.error ?? '', /2 windows matched/i);
  assert.equal(closeAttempted, false);
});

test('an application that remains open after WM_CLOSE is reported as partial success', async () => {
  const manager = new WindowsWindowManager(async (script) =>
    script.includes('[JarvisCloseWindow]::PostMessage') ? 'CLOSE_REQUESTED' : output([notepad]),
  );

  const result = await manager.closeWindow({ processName: 'notepad' });
  assert.equal(result.success, true);
  assert.equal(result.outcome, VerificationOutcome.PARTIAL_SUCCESS);
  assert.match(result.error ?? '', /save or confirmation/i);
});
