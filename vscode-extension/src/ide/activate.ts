import { promises as fs } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { Episode } from '../episodes';
import { COMMAND_ID, CommandRegistry } from './commands/registry';
import { ConversationStore } from './conversations';
import { IdeController } from './controller';
import { IndexManager } from './indexManager';
import { CHAT_VIEW_ID, ChatViewProvider } from './ui/chatView';
import { registerVirtualDocs } from './ui/review';

export const IDE_KEY_SECRET = 'jarvis.ideKey';
export const IDE_KEY_FORMAT = /^jid_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/;

export interface IdeHost {
  context: vscode.ExtensionContext;
  baseUrl(): string;
  excludePaths(): string[];
  log(message: string): void;
  submitEpisode(episode: Episode): Promise<boolean>;
}

/** Loads `.jarvis/commands/*.md` from every workspace folder (bounded: 50 files of at most 16 KB). */
async function readCustomCommandFiles(): Promise<Array<{ name: string; content: string }>> {
  const files: Array<{ name: string; content: string }> = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const dir = join(folder.uri.fsPath, '.jarvis', 'commands');
    let names: string[];
    try { names = (await fs.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.md')).sort(); } catch { continue; }
    for (const name of names.slice(0, 50)) {
      try {
        const content = await fs.readFile(join(dir, name), 'utf8');
        files.push({ name, content: content.slice(0, 16_000) });
      } catch { /* unreadable file: skip */ }
    }
  }
  return files;
}

/** Copies one of the bundled templates to `.jarvis/commands/<id>.md` in the first workspace folder and opens it. Never overwrites. */
async function addCustomCommand(extensionPath: string): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) { void vscode.window.showWarningMessage('Open a workspace folder first.'); return; }
  const templateDir = join(extensionPath, 'templates', 'commands');
  let templates: string[] = [];
  try { templates = (await fs.readdir(templateDir)).filter((name) => name.endsWith('.md')).sort(); } catch { /* none bundled */ }
  const picked = await vscode.window.showQuickPick([{ label: 'Blank command', file: '' }, ...templates.map((file) => ({ label: `Start from ${file}`, file }))], { placeHolder: 'New JARVIS slash command' });
  if (!picked) return;
  const id = await vscode.window.showInputBox({
    prompt: 'Command id (used as /id)', value: picked.file.replace(/\.md$/, ''),
    validateInput: (value) => (COMMAND_ID.test(value) ? undefined : 'Lower-case letters, digits and hyphens, starting with a letter'),
  });
  if (!id) return;
  const dir = join(folder.uri.fsPath, '.jarvis', 'commands');
  const target = join(dir, `${id}.md`);
  const content = picked.file
    ? await fs.readFile(join(templateDir, picked.file), 'utf8')
    : '---\ndescription: What this command does\nrequires: file\nhint: optional argument\n---\nYour prompt. Placeholders: {{path}} {{language}} {{code}} {{args}} {{problems}} {{diff}} {{platform}}\n';
  await fs.mkdir(dir, { recursive: true });
  try { await fs.writeFile(target, content, { encoding: 'utf8', flag: 'wx' }); } catch {
    void vscode.window.showWarningMessage(`.jarvis/commands/${id}.md already exists; opening it instead.`);
  }
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(target)));
}

export function activateIde(host: IdeHost): { controller: IdeController } {
  const { context } = host;
  const cfg = () => vscode.workspace.getConfiguration('jarvis');
  const excludes = () => [...new Set([...host.excludePaths(), ...cfg().get<string[]>('index.excludePaths', [])])];

  const registry = new CommandRegistry();
  const reloadCommands = async () => {
    const { added, errors } = registry.loadCustom(await readCustomCommandFiles());
    host.log(`custom commands: ${added.length} loaded${errors.length ? `, ${errors.length} skipped` : ''}`);
    for (const error of errors) host.log(`custom command: ${error}`);
    if (errors.length) void vscode.window.showWarningMessage(`JARVIS skipped ${errors.length} custom command file(s): ${errors[0]}`);
    await controller.pushState();
  };

  const index = new IndexManager(context.globalStorageUri.fsPath, () => cfg().get<boolean>('index.enabled', true), excludes, host.log);
  const docs = registerVirtualDocs(context);
  const conversations = new ConversationStore(context.globalState);
  const controller: IdeController = new IdeController({
    context, index, registry, conversations, docs, baseUrl: host.baseUrl, excludes, log: host.log,
    ideKey: async () => context.secrets.get(IDE_KEY_SECRET),
    submitEpisode: host.submitEpisode,
  });
  index.onChange = () => controller.pushContext();

  const provider = new ChatViewProvider(context.extensionUri, {
    onMessage: (message) => void controller.handleMessage(message),
    onAttach: (post) => controller.attach(post),
    onDetach: () => controller.detach(),
  });

  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  bar.text = '$(comment-discussion) JARVIS';
  bar.tooltip = 'Open the JARVIS chat';
  bar.command = 'jarvis.openChat';
  bar.show();

  const open = async () => { await provider.reveal(); await controller.pushState(); };

  context.subscriptions.push(
    index, bar,
    vscode.window.registerWebviewViewProvider(CHAT_VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.onDidChangeActiveTextEditor((editor) => controller.trackEditor(editor)),
    vscode.window.onDidChangeTextEditorSelection((event) => { if (event.textEditor === vscode.window.activeTextEditor) controller.trackEditor(event.textEditor); }),
    vscode.commands.registerCommand('jarvis.openChat', open),
    vscode.commands.registerCommand('jarvis.newChat', async () => { await open(); await controller.handleMessage({ type: 'newConversation' }); }),
    vscode.commands.registerCommand('jarvis.slashCommands', async () => { await open(); await controller.showCommands(); }),
    vscode.commands.registerCommand('jarvis.explainSelection', async () => { await open(); await controller.sendFromCommand('/explain'); }),
    vscode.commands.registerCommand('jarvis.fixSelection', async () => { await open(); await controller.sendFromCommand('/fix'); }),
    vscode.commands.registerCommand('jarvis.generateTests', async () => { await open(); await controller.sendFromCommand('/generate-tests'); }),
    vscode.commands.registerCommand('jarvis.reviewFile', async () => { await open(); await controller.sendFromCommand('/review'); }),
    vscode.commands.registerCommand('jarvis.agentTask', async () => {
      const task = await vscode.window.showInputBox({ title: 'JARVIS agent', prompt: 'Describe the change. JARVIS proposes a plan and file diffs; you approve each file and each command.', ignoreFocusOut: true });
      if (task) { await open(); await controller.sendFromCommand(task, 'agent'); }
    }),
    vscode.commands.registerCommand('jarvis.addWorkspaceFolders', async () => {
      const selected = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: true,
        openLabel: 'Add folders to the JARVIS workspace',
      });
      if (!selected?.length) return;
      const current = vscode.workspace.workspaceFolders ?? [];
      const pathKey = (path: string) => {
        const normalized = resolve(path);
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      };
      const existingPaths = new Set(current.map((folder) => pathKey(folder.uri.fsPath)));
      const names = new Set(current.map((folder) => folder.name.toLowerCase()));
      const additions: Array<{ uri: vscode.Uri; name: string }> = [];
      for (const uri of selected) {
        if (existingPaths.has(pathKey(uri.fsPath))) continue;
        const base = basename(uri.fsPath) || uri.fsPath;
        let name = base;
        let suffix = 2;
        while (names.has(name.toLowerCase())) name = `${base} (${suffix++})`;
        names.add(name.toLowerCase());
        existingPaths.add(pathKey(uri.fsPath));
        additions.push({ uri, name });
      }
      if (!additions.length) { void vscode.window.showInformationMessage('Those folders are already in the VS Code workspace.'); return; }
      const added = vscode.workspace.updateWorkspaceFolders(current.length, 0, ...additions);
      if (!added) { void vscode.window.showErrorMessage('VS Code could not add the selected folders to the workspace.'); return; }
      void vscode.window.showInformationMessage(`Added ${additions.length} folder(s). JARVIS will index eligible files; secrets and excluded paths remain blocked.`);
    }),
    vscode.commands.registerCommand('jarvis.setIdeKey', async () => {
      const value = await vscode.window.showInputBox({
        title: 'JARVIS IDE key', prompt: 'Create one in JARVIS Studio (Learning page) or with: npm run ide-key -- create <name>. Stored in VS Code SecretStorage, never in settings.',
        password: true, ignoreFocusOut: true, validateInput: (v) => (IDE_KEY_FORMAT.test(v.trim()) ? undefined : 'Expected a key starting with jid_'),
      });
      if (!value) return;
      await context.secrets.store(IDE_KEY_SECRET, value.trim());
      void vscode.window.showInformationMessage('JARVIS IDE key saved.');
      await controller.pushState();
    }),
    vscode.commands.registerCommand('jarvis.clearIdeKey', async () => { await context.secrets.delete(IDE_KEY_SECRET); void vscode.window.showInformationMessage('JARVIS IDE key removed.'); await controller.pushState(); }),
    vscode.commands.registerCommand('jarvis.rebuildIndex', async () => {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'JARVIS: rebuilding the workspace index' }, () => index.rebuild());
      void vscode.window.showInformationMessage(`JARVIS indexed ${index.totalFiles()} files (local only).`);
    }),
    vscode.commands.registerCommand('jarvis.reloadCommands', reloadCommands),
    vscode.commands.registerCommand('jarvis.addCustomCommand', () => addCustomCommand(context.extensionUri.fsPath)),
    vscode.commands.registerCommand('jarvis.buildProfile', () => controller.buildProfile()),
    vscode.commands.registerCommand('jarvis.sendProfile', () => controller.sendProfile()),
    vscode.commands.registerCommand('jarvis.openWalkthrough', () => vscode.commands.executeCommand('workbench.action.openWalkthrough', 'jarvis-local.jarvis-learn#jarvis.welcome', false)),
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/.jarvis/commands/*.md');
  context.subscriptions.push(watcher, watcher.onDidChange(() => void reloadCommands()), watcher.onDidCreate(() => void reloadCommands()), watcher.onDidDelete(() => void reloadCommands()));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('jarvis')) void controller.pushState();
  }));

  index.start();
  void reloadCommands();
  if (!context.globalState.get<boolean>('jarvis.walkthroughShown')) {
    void context.globalState.update('jarvis.walkthroughShown', true);
    void vscode.commands.executeCommand('jarvis.openWalkthrough');
  }
  return { controller };
}
