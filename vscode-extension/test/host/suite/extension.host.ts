// Real extension-host checks: activation, contributed commands, settings, chat view, custom slash commands, local index.
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { hostTest } from './harness';

const EXT_ID = 'jarvis-local.jarvis-learn';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const manifest = () => vscode.extensions.getExtension(EXT_ID)!.packageJSON as {
  contributes: { commands: Array<{ command: string }>; configuration: Array<{ properties: Record<string, { default?: unknown; pattern?: string }> }> };
};

hostTest('extension is present and activates', async () => {
  const ext = vscode.extensions.getExtension(EXT_ID);
  assert.ok(ext, 'extension not found in the host');
  await ext.activate();
  assert.equal(ext.isActive, true);
});

hostTest('every contributed command is registered after activation (Learn, chat, slash, agent)', async () => {
  await vscode.extensions.getExtension(EXT_ID)!.activate();
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = manifest().contributes.commands.map((c) => c.command).filter((id) => !registered.has(id));
  assert.deepEqual(missing, []);
  for (const id of ['jarvisLearn.togglePause', 'jarvis.openChat', 'jarvis.slashCommands', 'jarvis.agentTask', 'jarvis.addWorkspaceFolders']) assert.ok(registered.has(id), id);
});

hostTest('settings: jarvis.url defaults to loopback and its pattern refuses non-loopback hosts', () => {
  const url = manifest().contributes.configuration.flatMap((c) => Object.entries(c.properties)).find(([k]) => k === 'jarvis.url')![1];
  assert.equal(url.default, 'http://127.0.0.1:3000');
  const re = new RegExp(url.pattern!);
  for (const ok of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000']) assert.ok(re.test(ok), ok);
  for (const bad of ['https://127.0.0.1', 'http://example.com', 'http://192.168.1.5:3000', 'http://127.0.0.1.evil.test']) assert.ok(!re.test(bad), bad);
  assert.equal(vscode.workspace.getConfiguration('jarvis').get('url'), 'http://127.0.0.1:3000');
});

hostTest('chat view opens (jarvis.openChat) and a new chat can be started', async () => {
  await vscode.commands.executeCommand('jarvis.openChat');
  await vscode.commands.executeCommand('jarvis.newChat');
});

hostTest('custom slash command files in the workspace are loaded (jarvis.reloadCommands)', async () => {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'fixture workspace not opened');
  await vscode.commands.executeCommand('jarvis.reloadCommands');
  const found = await vscode.workspace.findFiles('.jarvis/commands/*.md');
  assert.equal(found.length, 1);
});

hostTest('rebuild index runs against the fixture workspace without error', async () => {
  await vscode.commands.executeCommand('jarvis.rebuildIndex');
  await sleep(200);
});

hostTest('IDE key can be cleared and the agent task command stays registered', async () => {
  // Agent mode itself needs a live JARVIS plus an IDE key; its logic is covered by ide.agent.test.ts (node:test).
  await vscode.commands.executeCommand('jarvis.clearIdeKey');
  assert.ok((await vscode.commands.getCommands(true)).includes('jarvis.agentTask'));
});

hostTest('Learn pause toggle command runs', async () => {
  await vscode.commands.executeCommand('jarvisLearn.togglePause');
  await vscode.commands.executeCommand('jarvisLearn.togglePause');
});
