import * as vscode from 'vscode';
import { join } from 'node:path';
import type { PlannedChange } from '../diff/editPlan';

/**
 * Review and apply planned changes (E3:D4.20). Each file opens in VS Code's diff editor against a read-only virtual
 * copy; nothing touches the workspace until the user accepts, per file or all at once. Accepted changes are applied
 * with a single WorkspaceEdit, which VS Code can undo as one step.
 */

const SCHEME_BEFORE = 'jarvis-before';
const SCHEME_AFTER = 'jarvis-after';

export class VirtualDocs implements vscode.TextDocumentContentProvider {
  private readonly docs = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  provideTextDocumentContent(uri: vscode.Uri): string { return this.docs.get(uri.toString()) ?? ''; }

  set(scheme: string, path: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme, path: '/' + path.replace(/^\/+/, '') });
    this.docs.set(uri.toString(), text);
    this.emitter.fire(uri);
    return uri;
  }

  clear(): void { this.docs.clear(); }
}

export function registerVirtualDocs(context: vscode.ExtensionContext): VirtualDocs {
  const docs = new VirtualDocs();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME_BEFORE, docs),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME_AFTER, docs),
  );
  return docs;
}

const label = (change: PlannedChange) => `${change.action === 'create' ? 'new' : change.action === 'delete' ? 'delete' : 'edit'}  ${change.path}`;

export async function showDiff(docs: VirtualDocs, change: PlannedChange): Promise<void> {
  const left = docs.set(SCHEME_BEFORE, change.path, change.before ?? '');
  const right = docs.set(SCHEME_AFTER, change.path, change.after ?? '');
  await vscode.commands.executeCommand('vscode.diff', left, right, `JARVIS: ${label(change)}`, { preview: true });
}

async function showTaskDiff(docs: VirtualDocs, changes: readonly PlannedChange[]): Promise<void> {
  const render = (side: 'before' | 'after') => changes.map((change) => {
    const content = change[side];
    const state = content === undefined ? '(file absent)' : content;
    return `===== ${label(change)} =====\n${state}\n`;
  }).join('\n');
  const left = docs.set(SCHEME_BEFORE, 'task-before.txt', render('before'));
  const right = docs.set(SCHEME_AFTER, 'task-after.txt', render('after'));
  await vscode.commands.executeCommand('vscode.diff', left, right, 'JARVIS: Full task diff', { preview: true });
}

/**
 * Returns accepted paths. Task review opens one combined diff and asks once; optional file review asks per file.
 * Changes with errors are never offered for acceptance.
 */
export async function reviewChanges(docs: VirtualDocs, changes: readonly PlannedChange[], plan: readonly string[]): Promise<string[]> {
  const valid = changes.filter((change) => !change.error);
  const invalid = changes.filter((change) => change.error);
  const summary = [
    ...(plan.length ? ['Plan:', ...plan.map((step, i) => `${i + 1}. ${step}`), ''] : []),
    ...valid.map((change) => `  ${label(change)}`),
    ...invalid.map((change) => `  cannot apply: ${change.path} (${change.error})`),
  ].join('\n');
  if (!valid.length) { await vscode.window.showWarningMessage('JARVIS could not turn the proposal into applicable changes.', { modal: true, detail: summary }); return []; }
  const choice = await vscode.window.showInformationMessage(`JARVIS proposes changes to ${valid.length} file${valid.length === 1 ? '' : 's'}.`, { modal: true, detail: summary }, 'Review full task diff', 'Review each file', 'Cancel');
  if (choice === 'Review full task diff') {
    await showTaskDiff(docs, valid);
    const decision = await vscode.window.showInformationMessage('Apply all changes shown in the JARVIS task diff?', { modal: true, detail: summary }, 'Apply all', 'Cancel');
    return decision === 'Apply all' ? valid.map((change) => change.path) : [];
  }
  if (choice !== 'Review each file') return [];
  const accepted: string[] = [];
  for (const [position, change] of valid.entries()) {
    await showDiff(docs, change);
    const remaining = valid.length - position - 1;
    const decision = await vscode.window.showInformationMessage(`${label(change)}`, { modal: true, detail: `File ${position + 1} of ${valid.length}. Apply this change?` },
      'Apply', 'Skip', ...(remaining ? ['Apply this and the rest'] : []), 'Stop');
    if (decision === 'Apply') accepted.push(change.path);
    else if (decision === 'Apply this and the rest') { accepted.push(...valid.slice(position).map((item) => item.path)); break; }
    else if (decision === 'Stop' || decision === undefined) break;
  }
  return accepted;
}

/** Applies the changes in one WorkspaceEdit. Files are left unsaved so the user can still undo. */
export async function applyPlannedChanges(root: string, changes: readonly PlannedChange[]): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  for (const change of changes) {
    const uri = vscode.Uri.file(join(root, change.path));
    if (change.action === 'delete') edit.deleteFile(uri, { ignoreIfNotExists: true });
    else if (change.action === 'create') {
      edit.createFile(uri, { ignoreIfExists: false });
      edit.insert(uri, new vscode.Position(0, 0), change.after ?? '');
    } else {
      const text = change.before ?? '';
      const lines = text.split('\n');
      edit.replace(uri, new vscode.Range(0, 0, lines.length - 1, lines[lines.length - 1]!.length), change.after ?? '');
    }
  }
  return vscode.workspace.applyEdit(edit);
}
