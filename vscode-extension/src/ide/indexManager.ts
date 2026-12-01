import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import * as vscode from 'vscode';
import { WorkspaceIndex, type SearchHit } from './index/workspaceIndex';

/**
 * Keeps one WorkspaceIndex per workspace folder in globalStorage: loaded at startup, refreshed in the background,
 * updated incrementally on save/create/delete, and persisted (debounced) only when something changed.
 */
export class IndexManager implements vscode.Disposable {
  private readonly indexes = new Map<string, WorkspaceIndex>();
  private readonly disposables: vscode.Disposable[] = [];
  private persistTimer: NodeJS.Timeout | undefined;
  private refreshing = false;
  onChange: () => void = () => undefined;

  constructor(private readonly storageDir: string, private readonly enabled: () => boolean, private readonly excludes: () => readonly string[], private readonly log: (message: string) => void) {}

  start(): void {
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => void this.touch(doc.uri)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refreshAll()),
    );
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    this.disposables.push(watcher, watcher.onDidCreate((uri) => void this.touch(uri)), watcher.onDidDelete((uri) => this.drop(uri)));
    setTimeout(() => void this.refreshAll(), 1500);
  }

  roots(): string[] { return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath); }

  indexFor(root: string): WorkspaceIndex {
    let index = this.indexes.get(root);
    if (!index) { index = new WorkspaceIndex(root, { excludePaths: this.excludes }); this.indexes.set(root, index); }
    return index;
  }

  private file(root: string): string { return join(this.storageDir, `index-${createHash('sha1').update(root).digest('hex').slice(0, 16)}.json`); }

  private locate(uri: vscode.Uri): { root: string; rel: string } | undefined {
    if (uri.scheme !== 'file') return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return undefined;
    const rel = relative(folder.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
    return rel && !rel.startsWith('..') ? { root: folder.uri.fsPath, rel } : undefined;
  }

  private async touch(uri: vscode.Uri): Promise<void> {
    if (!this.enabled()) return;
    const where = this.locate(uri);
    if (!where) return;
    const index = this.indexFor(where.root);
    await index.updateFile(where.rel);
    this.schedulePersist();
    this.onChange();
  }

  private drop(uri: vscode.Uri): void {
    const where = this.locate(uri);
    if (!where) return;
    this.indexFor(where.root).removePath(where.rel);
    this.schedulePersist();
    this.onChange();
  }

  private async refreshRoot(root: string): Promise<void> {
    const index = this.indexFor(root);
    if (!index.stats().files) {
      try { index.load(await fs.readFile(this.file(root), 'utf8')); } catch { /* no saved index yet */ }
    }
    const result = await index.refresh();
    this.log(`index ${root}: +${result.added} ~${result.updated} -${result.removed}, ${index.stats().files} files`);
    this.schedulePersist();
  }

  async refreshAll(): Promise<void> {
    if (!this.enabled() || this.refreshing) return;
    this.refreshing = true;
    try { for (const root of this.roots()) await this.refreshRoot(root); } catch (error) { this.log(`index refresh failed: ${error instanceof Error ? error.message : 'unknown'}`); }
    finally { this.refreshing = false; this.onChange(); }
  }

  /** Throws away and rebuilds the index of every workspace folder. */
  async rebuild(): Promise<void> {
    this.indexes.clear();
    for (const root of this.roots()) await fs.rm(this.file(root), { force: true });
    await this.refreshAll();
  }

  private schedulePersist(): void {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => void this.persist(), 5000);
  }

  async persist(): Promise<void> {
    for (const [root, index] of this.indexes) {
      if (!index.dirty) continue;
      try {
        await fs.mkdir(this.storageDir, { recursive: true });
        await fs.writeFile(this.file(root), index.serialize(), 'utf8');
        index.dirty = false;
      } catch (error) { this.log(`index not saved: ${error instanceof Error ? error.message : 'unknown'}`); }
    }
  }

  /** Search across all workspace folders; paths are workspace-relative (prefixed with the folder name when several folders are open). */
  search(query: string, limit: number): Array<SearchHit & { root: string }> {
    const hits: Array<SearchHit & { root: string }> = [];
    for (const root of this.roots()) for (const hit of this.indexFor(root).search(query, limit)) hits.push({ ...hit, root });
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  totalFiles(): number { return [...this.indexes.values()].reduce((sum, index) => sum + index.stats().files, 0); }

  dispose(): void {
    clearTimeout(this.persistTimer);
    void this.persist();
    for (const item of this.disposables) item.dispose();
  }
}
