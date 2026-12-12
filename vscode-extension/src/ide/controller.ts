import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { requireLoopbackBase } from '../loopback';
import { redactText } from '../redact';
import { filterDiff } from '../gitParse';
import type { Episode } from '../episodes';
import { runAgent, DEFAULT_AGENT_LIMITS } from './agent/loop';
import {
  CommandRegistry, describeNeeds, missingContext, parseMentions, parseSlashInput, renderTemplate,
  type ContextNeed, type Mention, type SlashCommand,
} from './commands/registry';
import { ConversationStore, type ChatMessage } from './conversations';
import { deployDocCandidates, deployStepsFromPackageJson, extractDeploySteps, type DeployStep } from './deploy';
import { parseEditPlan, planChanges, planFromUnifiedDiff, replaceRange, type PlannedChange } from './diff/editPlan';
import type { IndexManager } from './indexManager';
import { IdeHttpError, ideGet, idePost, streamChat } from './jarvisClient';
import { extractCodeBlocks, isDiffBlock, isShellBlock, commandText } from './markdown';
import { findOrgRoots, formatOrgContext, readOrgSources, type OrgSourceText } from './orgSources';
import { deriveProfile, profileToEpisode, profileToText, validateProfile, type ProjectProfile } from './profile';
import { isProtectedPath, safeRelativePath } from './safety';
import { applyPlannedChanges, reviewChanges, type VirtualDocs } from './ui/review';
import { confirmRun, riskNote, runInTerminal } from './ui/terminal';

const exec = promisify(execFile);
const MAX_FILE_CHARS = 16_000;
const PROFILE_FILE = '.jarvis/project-profile.json';

export interface ChipState { file?: boolean; selection?: boolean; extra?: Array<{ kind: 'file' | 'folder' | 'symbol'; value: string }> }
type Mode = 'chat' | 'agent';

interface Gathered {
  payload: {
    files: Array<{ path: string; language?: string; content: string }>;
    selection?: { path: string; startLine: number; endLine: number; text: string };
    snippets: Array<{ path: string; startLine?: number; endLine?: number; text: string }>;
    symbols: Array<{ name: string; kind: string; path: string; line: number }>;
    profile?: string;
  };
  available: ContextNeed[];
  values: Record<string, string>;
}

export interface ControllerDeps {
  context: vscode.ExtensionContext;
  index: IndexManager;
  registry: CommandRegistry;
  conversations: ConversationStore;
  docs: VirtualDocs;
  baseUrl(): string;
  ideKey(): Promise<string | undefined>;
  excludes(): string[];
  log(message: string): void;
  submitEpisode(episode: Episode): Promise<boolean>;
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

export class IdeController {
  private post: (message: unknown) => void = () => undefined;
  private activeId: string | undefined;
  private mode: Mode;
  private busy = false;
  private abort: AbortController | undefined;
  private lastEditor: vscode.TextEditor | undefined;
  private readonly cfg = () => vscode.workspace.getConfiguration('jarvis');

  constructor(private readonly deps: ControllerDeps) {
    this.mode = deps.context.globalState.get<Mode>('jarvis.mode', 'chat');
    this.lastEditor = vscode.window.activeTextEditor;
    this.activeId = deps.conversations.list()[0]?.id;
  }

  // ---------------------------------------------------------------- view wiring
  attach(post: (message: unknown) => void): void { this.post = post; }
  detach(): void { this.post = () => undefined; }

  trackEditor(editor: vscode.TextEditor | undefined): void {
    if (editor && editor.document.uri.scheme === 'file') this.lastEditor = editor;
    this.pushContext();
  }

  private editor(): vscode.TextEditor | undefined {
    const visible = this.lastEditor && vscode.window.visibleTextEditors.includes(this.lastEditor) ? this.lastEditor : undefined;
    return visible ?? vscode.window.activeTextEditor;
  }

  private roots(): string[] { return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath); }

  private display(root: string, rel: string): string {
    const roots = this.roots();
    if (roots.length < 2) return rel;
    const name = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))?.name ?? basename(root);
    return `${name}/${rel}`;
  }

  /** Maps a (possibly folder-prefixed) workspace-relative path to a real file location, refusing protected and escaping paths. */
  private resolveRel(path: string): { root: string; rel: string; abs: string } | undefined {
    const safe = safeRelativePath(path);
    if (!safe || isProtectedPath(safe, this.deps.excludes())) return undefined;
    const roots = this.roots();
    if (!roots.length) return undefined;
    let root = roots[0]!;
    let rel = safe;
    if (roots.length > 1) {
      const [first, ...rest] = safe.split('/');
      const match = roots.find((candidate) => {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(candidate));
        return folder?.name === first || basename(candidate) === first;
      });
      if (match && rest.length) { root = match; rel = rest.join('/'); }
    }
    const abs = resolve(root, rel);
    return abs.startsWith(resolve(root) + sep) ? { root, rel, abs } : undefined;
  }

  private async readText(path: string, max = 400_000): Promise<string | undefined> {
    const location = this.resolveRel(path);
    if (!location) return undefined;
    try {
      const stat = await fs.stat(location.abs);
      if (!stat.isFile() || stat.size > max) return undefined;
      return await fs.readFile(location.abs, 'utf8');
    } catch { return undefined; }
  }

  // ---------------------------------------------------------------- state
  private contextInfo() {
    const editor = this.editor();
    let file: string | null = null;
    let selection: string | null = null;
    if (editor && editor.document.uri.scheme === 'file') {
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const rel = folder ? vscode.workspace.asRelativePath(editor.document.uri, false).replace(/\\/g, '/') : editor.document.fileName.split(/[\\/]/).pop() ?? '';
      if (!isProtectedPath(rel, this.deps.excludes())) {
        file = rel;
        if (!editor.selection.isEmpty) selection = `L${editor.selection.start.line + 1}-${editor.selection.end.line + 1}`;
      }
    }
    return { file, selection };
  }

  pushContext(): void { this.post({ type: 'context', context: this.contextInfo(), indexFiles: this.deps.index.totalFiles() }); }

  async pushState(): Promise<void> {
    const conversation = this.activeId ? this.deps.conversations.get(this.activeId) : undefined;
    this.post({
      type: 'state',
      state: {
        conversations: this.deps.conversations.list(), activeId: conversation?.id ?? null, messages: conversation?.messages ?? [],
        commands: this.deps.registry.list().map((c) => ({ id: c.id, description: c.description, hint: c.hint, source: c.source })),
        mode: this.mode, keySet: Boolean(await this.deps.ideKey()), busy: this.busy, context: this.contextInfo(), indexFiles: this.deps.index.totalFiles(),
      },
    });
  }

  private ensureConversation(): string {
    if (this.activeId && this.deps.conversations.get(this.activeId)) return this.activeId;
    this.activeId = this.deps.conversations.create().id;
    return this.activeId;
  }

  private setBusy(value: boolean): void { this.busy = value; this.post({ type: 'busy', value }); }

  private add(convId: string, message: Omit<ChatMessage, 'id' | 'ts'>): ChatMessage {
    const saved = this.deps.conversations.append(convId, message);
    this.post({ type: 'append', message: saved });
    return saved;
  }

  private notice(convId: string, text: string, kind: 'notice' | 'error' = 'notice'): void {
    this.add(convId, { role: 'assistant', content: text, kind });
  }

  // ---------------------------------------------------------------- webview messages
  async handleMessage(message: Record<string, unknown>): Promise<void> {
    try {
      switch (message['type']) {
        case 'ready': await this.pushState(); break;
        case 'send': await this.send(String(message['text'] ?? ''), message['mode'] === 'agent' ? 'agent' : 'chat', (message['chips'] ?? {}) as ChipState); break;
        case 'stop': this.abort?.abort(); break;
        case 'newConversation': this.activeId = this.deps.conversations.create().id; await this.pushState(); break;
        case 'openConversation': if (typeof message['id'] === 'string' && this.deps.conversations.get(message['id'])) { this.activeId = message['id']; await this.pushState(); } break;
        case 'deleteConversation':
          if (typeof message['id'] === 'string') { this.deps.conversations.delete(message['id']); if (this.activeId === message['id']) this.activeId = this.deps.conversations.list()[0]?.id; await this.pushState(); }
          break;
        case 'setMode': this.mode = message['mode'] === 'agent' ? 'agent' : 'chat'; void this.deps.context.globalState.update('jarvis.mode', this.mode); await this.pushState(); break;
        case 'setKey': await vscode.commands.executeCommand('jarvis.setIdeKey'); break;
        case 'pickChip': await this.pickChip(String(message['kind'])); break;
        case 'openFile': await this.openFile(String(message['path'] ?? ''), Number(message['line'] ?? 1)); break;
        case 'blockAction': await this.blockAction(String(message['messageId'] ?? ''), Number(message['index']), String(message['action'] ?? '')); break;
        case 'reviewEdits': await this.reviewEditsOf(String(message['messageId'] ?? '')); break;
        default: break;
      }
    } catch (error) {
      this.deps.log(`ui error: ${error instanceof Error ? error.message : 'unknown'}`);
      this.setBusy(false);
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'JARVIS hit an unexpected error.');
    }
  }

  /** Used by the editor context menu and command palette: opens the chat and sends a slash command. */
  async sendFromCommand(text: string, mode: Mode = 'chat'): Promise<void> {
    await this.pushState();
    await this.send(text, mode, {});
  }

  private async pickChip(kind: string): Promise<void> {
    if (kind === 'file') {
      const paths = this.roots().flatMap((root) => this.deps.index.indexFor(root).filePaths().map((rel) => this.display(root, rel))).slice(0, 2000);
      const picked = await vscode.window.showQuickPick(paths, { placeHolder: 'Add a file to the context' });
      if (picked) this.post({ type: 'addChip', chip: { kind: 'file', value: picked } });
    } else if (kind === 'folder') {
      const folders = new Set<string>();
      for (const root of this.roots()) for (const rel of this.deps.index.indexFor(root).filePaths()) { const parts = rel.split('/'); for (let i = 1; i < parts.length; i += 1) folders.add(this.display(root, parts.slice(0, i).join('/'))); }
      const picked = await vscode.window.showQuickPick([...folders].sort().slice(0, 2000), { placeHolder: 'Add a folder to the context' });
      if (picked) this.post({ type: 'addChip', chip: { kind: 'folder', value: picked } });
    } else if (kind === 'symbol') {
      const name = await vscode.window.showInputBox({ prompt: 'Symbol name (function, class, interface...)', validateInput: (value) => (/^[A-Za-z_$][\w$]*$/.test(value) ? undefined : 'Enter an identifier') });
      if (name) this.post({ type: 'addChip', chip: { kind: 'symbol', value: name } });
    }
  }

  private async openFile(path: string, line: number): Promise<void> {
    const location = this.resolveRel(path);
    if (!location) { void vscode.window.showWarningMessage('JARVIS will not open that path.'); return; }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(location.abs));
    const editor = await vscode.window.showTextDocument(doc, { preview: true });
    const position = new vscode.Position(Math.max(0, line - 1), 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
  }

  // ---------------------------------------------------------------- context
  private async gather(query: string, chips: ChipState, mentions: readonly Mention[], retrieval: boolean): Promise<Gathered> {
    const payload: Gathered['payload'] = { files: [], snippets: [], symbols: [] };
    const values: Record<string, string> = { platform: process.platform === 'win32' ? 'Windows (PowerShell)' : process.platform === 'darwin' ? 'macOS' : 'Linux' };
    const available: ContextNeed[] = [];
    if (this.roots().length) available.push('workspace');
    const editor = this.editor();
    const included = new Set<string>();
    let editorRel: string | undefined;
    if (editor && editor.document.uri.scheme === 'file') {
      const rel = vscode.workspace.asRelativePath(editor.document.uri, false).replace(/\\/g, '/');
      if (!isProtectedPath(rel, this.deps.excludes())) {
        editorRel = rel;
        const doc = editor.document;
        const selection = editor.selection;
        const wantFile = chips.file !== false;
        const wantSelection = chips.selection !== false && !selection.isEmpty;
        if (wantFile) {
          available.push('file');
          const text = doc.getText();
          let body = text;
          if (text.length > MAX_FILE_CHARS) {
            const center = selection.active.line;
            body = doc.getText(new vscode.Range(Math.max(0, center - 120), 0, Math.min(doc.lineCount - 1, center + 120), 1000));
          }
          payload.files.push({ path: rel, language: doc.languageId, content: clip(body, MAX_FILE_CHARS) });
          included.add(rel);
          values['path'] = rel; values['language'] = doc.languageId;
          const problems = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning).slice(0, 15)
            .map((d) => `line ${d.range.start.line + 1}: ${d.message}${d.source ? ` (${d.source})` : ''}`);
          values['problems'] = problems.join('\n') || 'none reported';
          values['code'] = clip(body, MAX_FILE_CHARS);
          payload.symbols.push(...(this.deps.index.indexFor(this.rootOf(editor.document.uri)).fileInfo(rel)?.symbols ?? []).slice(0, 25).map((s) => ({ ...s, path: rel })));
        }
        if (wantSelection) {
          available.push('selection');
          if (!wantFile) { available.push('file'); values['path'] = rel; values['language'] = doc.languageId; }
          const text = doc.getText(selection);
          payload.selection = { path: rel, startLine: selection.start.line + 1, endLine: selection.end.line + 1, text: clip(text, 8000) };
          values['code'] = clip(text, 8000);
        }
      }
    }
    // @file, @folder, @symbol mentions and chips
    const all: Array<{ kind: Mention['kind']; value: string }> = [...mentions, ...(chips.extra ?? [])].slice(0, 12);
    for (const mention of all) {
      if (mention.kind === 'file') {
        const text = await this.readText(mention.value);
        const location = this.resolveRel(mention.value);
        if (text !== undefined && location && payload.files.length < 8 && !included.has(mention.value)) { payload.files.push({ path: mention.value, content: clip(text, MAX_FILE_CHARS) }); included.add(mention.value); }
      } else if (mention.kind === 'folder') {
        const location = this.resolveRel(mention.value);
        if (location) {
          const listing = this.deps.index.indexFor(location.root).filesUnder(location.rel, 60);
          payload.snippets.push({ path: `${mention.value}/`, text: `Files under ${mention.value}:\n${listing.join('\n')}` });
        }
      } else {
        for (const root of this.roots()) for (const symbol of this.deps.index.indexFor(root).findSymbols(mention.value, 3)) {
          const text = await this.deps.index.indexFor(root).readRange(symbol.path, Math.max(1, symbol.line - 2), symbol.line + 40);
          if (text) payload.snippets.push({ path: this.display(root, symbol.path), startLine: symbol.line, endLine: symbol.line + 40, text });
        }
      }
    }
    // Project-aware retrieval from the local index.
    if (retrieval && this.cfg().get<boolean>('index.useForChat', true) && query.trim().length > 2) {
      let taken = 0;
      for (const hit of this.deps.index.search(query, 12)) {
        if (taken >= 6) break;
        const shown = this.display(hit.root, hit.path);
        if (included.has(shown) || included.has(hit.path) || hit.path === editorRel) continue;
        const text = await this.deps.index.indexFor(hit.root).readRange(hit.path, hit.start, hit.end);
        if (!text) continue;
        payload.snippets.push({ path: shown, startLine: hit.start, endLine: hit.end, text: clip(text, 3000) });
        taken += 1;
      }
    }
    const profile = await this.readProfile();
    if (profile) payload.profile = profileToText(profile);
    if (!values['code']) values['code'] = '';
    values['args'] = query;
    return { payload, available, values };
  }

  private rootOf(uri: vscode.Uri): string { return vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? this.roots()[0] ?? ''; }

  // ---------------------------------------------------------------- model calls
  private async requireKey(convId: string): Promise<string | undefined> {
    const key = await this.deps.ideKey();
    if (!key) { this.notice(convId, 'JARVIS needs an IDE key. Use the "Set IDE key" button or the command "JARVIS: Set IDE key".'); await this.pushState(); }
    return key;
  }

  private callOptions(key: string, signal?: AbortSignal) {
    return { baseUrl: requireLoopbackBase(this.deps.baseUrl()), ideKey: key, ...(signal ? { signal } : {}) };
  }

  /** Streams one assistant reply into the conversation and returns the final text. */
  private async stream(convId: string, key: string, body: { text: string; command?: string; mode: 'chat' | 'agent' | 'edits'; history: unknown[]; context: Gathered['payload'] }, extra: Partial<ChatMessage> = {}): Promise<string | undefined> {
    const id = newId();
    const controller = new AbortController();
    this.abort = controller;
    let meta: Partial<ChatMessage> = {};
    this.post({ type: 'streamStart', message: { id, role: 'assistant', content: '', ts: Date.now(), ...(body.command ? { command: body.command } : {}), ...extra } });
    let text = '';
    let failed: string | undefined;
    try {
      const model = this.cfg().get<string>('model', '').trim();
      const result = await streamChat(this.callOptions(key, controller.signal), { ...body, ...(model ? { model } : {}) }, {
        onMeta: (m) => { meta = { ...(m.model ? { model: m.model } : {}), ...(m.local !== undefined ? { local: m.local } : {}), ...(m.sources?.length ? { sources: m.sources } : {}) }; },
        onDelta: (delta) => { text += delta; this.post({ type: 'streamDelta', id, text: delta, meta }); },
      });
      text = result.text || text;
    } catch (error) {
      if (!controller.signal.aborted) failed = error instanceof Error ? error.message : 'The request failed.';
    } finally { this.abort = undefined; }
    const stopped = controller.signal.aborted;
    if (failed && !text.trim()) {
      this.deps.conversations.append(convId, { role: 'assistant', content: failed, kind: 'error', id });
      this.post({ type: 'streamEnd', message: { id, role: 'assistant', content: failed, ts: Date.now(), kind: 'error' } });
      return undefined;
    }
    const content = stopped ? text + '\n\n_Stopped._' : failed ? `${text}\n\n_${failed}_` : text;
    const commitIndex = extra.kind === 'commit' ? extractCodeBlocks(content).find((b) => !isShellBlock(b))?.index : undefined;
    const saved = this.deps.conversations.append(convId, { role: 'assistant', content, id, ...(body.command ? { command: body.command } : {}), ...extra, ...meta, ...(commitIndex !== undefined ? { commitIndex } : {}) });
    this.post({ type: 'streamEnd', message: saved });
    return text;
  }

  // ---------------------------------------------------------------- send
  async send(raw: string, mode: Mode, chips: ChipState): Promise<void> {
    if (this.busy || !raw.trim()) return;
    const convId = this.ensureConversation();
    const parsed = parseSlashInput(raw);
    const history = this.deps.conversations.history(convId);
    this.add(convId, { role: 'user', content: raw, ...(parsed.kind === 'slash' ? { command: parsed.id } : {}) });
    this.setBusy(true);
    try {
      if (parsed.kind === 'slash') {
        const command = this.deps.registry.get(parsed.id);
        if (!command) {
          this.notice(convId, `There is no command /${parsed.id}. Available: ${this.deps.registry.list().map((c) => '/' + c.id).join(', ')}`);
          return;
        }
        await this.runCommand(convId, command, parsed.args, history, chips);
      } else if (mode === 'agent') {
        await this.runAgentTask(convId, raw, chips);
      } else {
        const { text, mentions } = parseMentions(raw);
        const key = await this.requireKey(convId);
        if (!key) return;
        const gathered = await this.gather(text, chips, mentions, true);
        await this.stream(convId, key, { text: text || raw, mode: 'chat', history, context: gathered.payload });
      }
    } catch (error) {
      this.notice(convId, error instanceof IdeHttpError || error instanceof Error ? error.message : 'The request failed.', 'error');
    } finally {
      this.setBusy(false);
      await this.pushState();
    }
  }

  private async runCommand(convId: string, command: SlashCommand, rawArgs: string, history: Array<{ role: 'user' | 'assistant'; content: string }>, chips: ChipState): Promise<void> {
    const { text: args, mentions } = parseMentions(rawArgs);
    const wantsRetrieval = command.kind !== 'org';
    const gathered = await this.gather(args, chips, mentions, wantsRetrieval && command.action !== 'search-code');
    // The staged diff is gathered below for /commit; every other requirement comes from the editor.
    const stillMissing = missingContext(command, gathered.available).filter((need) => need !== 'staged-diff');
    if (stillMissing.length) { this.notice(convId, `/${command.id} needs ${describeNeeds(stillMissing)}. Open a file${stillMissing.includes('selection') ? ' and select some code' : ''} and try again.`); return; }

    if (command.action === 'search-code') return this.searchCode(convId, args);
    if (command.action === 'git-diff') return this.showGitDiff(convId);
    if (command.action === 'knowledge-search') return this.knowledgeSearch(convId, args);
    if (command.action === 'deploy') return this.showDeploy(convId);

    const key = await this.requireKey(convId);
    if (!key) return;

    let text: string;
    let extra: Partial<ChatMessage> = {};
    if (command.requires.includes('staged-diff')) {
      const diff = await this.stagedDiff();
      if (diff === undefined) { this.notice(convId, 'Could not read the staged diff. Is this workspace a git repository with git on the PATH?'); return; }
      if (!diff.trim()) { this.notice(convId, `There are no staged changes. Stage the changes first, then run /${command.id} again.`); return; }
      gathered.values['diff'] = diff;
      if (command.action === 'commit') extra = { kind: 'commit' };
      text = renderTemplate(command.template, gathered.values);
    } else if (command.kind === 'org' && command.org) {
      const org = await this.orgContext(key, command.org, args);
      if (!org.files.length && !org.knowledge.length) {
        this.notice(convId, `No organization sources are available for /${command.id}, so JARVIS will not answer from memory.\n\n${org.missingText}\n\nOpen the workspace that contains the organization and Configuration folders, or set jarvis.org.organizationPath and jarvis.configurationPath.`);
        return;
      }
      gathered.payload.files.push(...org.files.slice(0, Math.max(0, 8 - gathered.payload.files.length)));
      gathered.payload.snippets.push(...org.knowledge);
      text = `${renderTemplate(command.template, gathered.values)}\n\n${org.missingText}`;
    } else if (command.action === 'rag-search') {
      const knowledge = await this.fetchKnowledge(key, args);
      gathered.payload.snippets.push(...knowledge.snippets);
      text = renderTemplate(command.template, gathered.values);
    } else {
      text = renderTemplate(command.template, gathered.values);
    }
    const mode = command.kind === 'edits' ? 'edits' : 'chat';
    await this.stream(convId, key, { text, command: command.id, mode, history, context: gathered.payload }, extra);
  }

  // ---------------------------------------------------------------- local commands
  private async searchCode(convId: string, query: string): Promise<void> {
    if (!query.trim()) { this.notice(convId, 'Usage: /search-code <keywords>'); return; }
    if (this.deps.index.totalFiles() === 0) { this.notice(convId, 'The workspace index is empty. Open a folder, or run "JARVIS: Rebuild workspace index".'); return; }
    const hits = this.deps.index.search(query, 12);
    if (!hits.length) { this.notice(convId, `No matches for "${query}" in the workspace index.`); return; }
    const lines = hits.map((hit) => `- [${this.display(hit.root, hit.path)}:${hit.start}-${hit.end}](jarvis-open:${this.display(hit.root, hit.path)}:${hit.start})  score ${hit.score}`);
    this.add(convId, { role: 'assistant', command: 'search-code', content: `Top matches for **${query.replace(/\*/g, '')}** in the local index:\n\n${lines.join('\n')}` });
  }

  private async fetchKnowledge(key: string, query: string): Promise<{ snippets: Gathered['payload']['snippets']; text: string; notices: string[] }> {
    const empty = { snippets: [], text: '', notices: [] as string[] };
    if (!query.trim()) return empty;
    try {
      const result = await idePost(this.callOptions(key), '/api/ide/search', { query, limit: 5 }) as {
        episodes: Array<{ id: string; text: string }>; reference: Array<{ label: string; content: string }>; notices: string[];
      };
      const snippets = [
        ...result.episodes.map((e) => ({ path: `jarvis-knowledge/episode-${e.id}`, text: e.text })),
        ...result.reference.map((r) => ({ path: `jarvis-knowledge/${r.label}`, text: r.content })),
      ].slice(0, 10);
      const text = snippets.map((s) => `### ${s.path}\n${s.text}`).join('\n\n');
      return { snippets, text, notices: result.notices ?? [] };
    } catch (error) {
      return { ...empty, notices: [error instanceof Error ? error.message : 'Knowledge search failed.'] };
    }
  }

  private async knowledgeSearch(convId: string, query: string): Promise<void> {
    if (!query.trim()) { this.notice(convId, 'Usage: /knowledge-search <keywords>'); return; }
    const key = await this.requireKey(convId);
    if (!key) return;
    const result = await this.fetchKnowledge(key, query);
    const body = result.snippets.length
      ? result.snippets.map((s) => `**${s.path}**\n\n${s.text.split('\n').slice(0, 14).join('\n')}`).join('\n\n---\n\n')
      : 'No approved knowledge matched. Only episodes and documents the owner approved in Studio are searchable.';
    this.add(convId, { role: 'assistant', command: 'knowledge-search', content: `${body}${result.notices.length ? '\n\n_' + result.notices.join(' ') + '_' : ''}` });
  }

  private async showDeploy(convId: string): Promise<void> {
    const steps: DeployStep[] = [];
    for (const root of this.roots()) {
      const index = this.deps.index.indexFor(root);
      const docs = deployDocCandidates(index.filePaths());
      if (!docs.includes('README.md') && index.hasFile('README.md')) docs.unshift('README.md');
      for (const rel of docs) {
        const text = await index.readRange(rel, 1, 4000);
        if (text) steps.push(...extractDeploySteps(this.display(root, rel), text));
      }
      if (index.hasFile('package.json')) { const pkg = await index.readRange('package.json', 1, 400); if (pkg) steps.push(...deployStepsFromPackageJson(pkg)); }
    }
    if (!steps.length) {
      this.add(convId, { role: 'assistant', command: 'deploy', kind: 'deploy', content: 'No documented deploy steps were found (README, deploy/release docs, or deploy/release scripts in package.json). JARVIS does not guess deploy commands. Document the steps under a "Deploy" heading in the README and run /deploy again.' });
      return;
    }
    const parts = steps.slice(0, 30).map((step) => `**${step.source}** - ${step.section}\n\`\`\`sh\n${step.command}\n\`\`\``);
    this.add(convId, {
      role: 'assistant', command: 'deploy', kind: 'deploy',
      content: `## Documented deploy steps\n\nJARVIS never deploys by itself. Each **Run...** button asks you to confirm that exact command before it goes to a terminal.\n\n${parts.join('\n\n')}`,
    });
  }

  // ---------------------------------------------------------------- organization sources
  private async orgContext(key: string, topic: NonNullable<SlashCommand['org']>, query: string) {
    const cfg = this.cfg();
    const roots = await findOrgRoots(this.roots(), { organization: cfg.get<string>('org.organizationPath', ''), configuration: cfg.get<string>('org.configurationPath', '') });
    const local = await readOrgSources(topic, roots);
    const found: OrgSourceText[] = [...local.found];
    let missing = [...local.missing];
    for (const item of local.missing) {
      try {
        const remote = await ideGet(this.callOptions(key), `/api/ide/standards?id=${encodeURIComponent(item.id)}`) as { found?: boolean; title?: string; content?: string; truncated?: boolean };
        if (remote.found && typeof remote.content === 'string') {
          found.push({ id: item.id, title: remote.title ?? item.title, path: `jarvis-server/${item.id}`, content: remote.content, truncated: remote.truncated === true });
          missing = missing.filter((m) => m.id !== item.id);
        }
      } catch { /* the server copy is optional */ }
    }
    const knowledge = (await this.fetchKnowledge(key, query || topic.replace(/-/g, ' '))).snippets;
    return {
      files: found.map((item) => ({ path: item.path, content: clip(item.content, MAX_FILE_CHARS) })),
      knowledge,
      missingText: formatOrgContext([], missing),
    };
  }

  // ---------------------------------------------------------------- git
  private gitCwd(): string | undefined {
    const editor = this.editor();
    const folder = editor ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : undefined;
    return folder?.uri.fsPath ?? this.roots()[0];
  }

  private async stagedDiff(): Promise<string | undefined> {
    const cwd = this.gitCwd();
    if (!cwd) return undefined;
    try {
      const { stdout } = await exec('git', ['diff', '--staged', '--no-color', '--no-ext-diff'], { cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      return redactText(filterDiff(stdout, this.deps.excludes(), 30_000));
    } catch { return undefined; }
  }

  private async showGitDiff(convId: string): Promise<void> {
    const cwd = this.gitCwd();
    if (!cwd) { this.notice(convId, 'Open a workspace folder first.'); return; }
    try {
      const [status, unstaged, staged] = await Promise.all([
        exec('git', ['status', '--short', '--branch'], { cwd, maxBuffer: 1024 * 1024, windowsHide: true }),
        exec('git', ['diff', '--no-color', '--no-ext-diff'], { cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true }),
        exec('git', ['diff', '--cached', '--no-color', '--no-ext-diff'], { cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true }),
      ]);
      const excludes = this.deps.excludes();
      const statusLines = status.stdout.split(/\r?\n/).filter((line) => {
        if (!line || line.startsWith('##')) return Boolean(line);
        return line.slice(3).split(' -> ').every((path) => !isProtectedPath(path, excludes));
      });
      const branch = statusLines.filter((line) => line.startsWith('##'));
      const files = statusLines.filter((line) => !line.startsWith('##'));
      const patch = [
        filterDiff(unstaged.stdout, excludes, 12_000),
        filterDiff(staged.stdout, excludes, 12_000),
      ].filter(Boolean).join('\n');
      const body = [
        `Repository: ${basename(cwd)}`,
        'Git status:',
        '```text',
        ...(branch.length ? branch : ['## status unavailable']),
        ...(files.length ? files : ['(no visible changed files)']),
        '```',
        patch
          ? `Current tracked-file diff (unstaged, then staged; secret/excluded paths removed):\n\n\`\`\`diff\n${redactText(patch)}\n\`\`\``
          : files.length
            ? 'There is no tracked-file diff. Git does not include untracked file contents in `git diff`.'
            : 'No staged or unstaged diff.',
      ].join('\n');
      this.add(convId, { role: 'assistant', command: 'git-diff', content: body });
    } catch (error) {
      this.notice(convId, `Could not read Git status and diff: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`, 'error');
    }
  }

  private async commitWith(message: string): Promise<void> {
    const cwd = this.gitCwd();
    const clean = message.trim().slice(0, 4000);
    if (!cwd || !clean) return;
    const staged = await this.stagedDiff();
    if (!staged?.trim()) { void vscode.window.showWarningMessage('There are no staged changes to commit.'); return; }
    const choice = await vscode.window.showWarningMessage('Commit the staged changes with this message?', { modal: true, detail: clean }, 'Commit');
    if (choice !== 'Commit') return;
    try {
      const { stdout } = await exec('git', ['commit', '-m', clean], { cwd, windowsHide: true });
      void vscode.window.showInformationMessage(stdout.split('\n')[0] || 'Committed.');
    } catch (error) {
      void vscode.window.showErrorMessage(`git commit failed: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`);
    }
  }

  // ---------------------------------------------------------------- block actions
  private findMessage(id: string): ChatMessage | undefined {
    return this.activeId ? this.deps.conversations.get(this.activeId)?.messages.find((m) => m.id === id) : undefined;
  }

  private async blockAction(messageId: string, index: number, action: string): Promise<void> {
    const message = this.findMessage(messageId);
    const block = message ? extractCodeBlocks(message.content).find((b) => b.index === index) : undefined;
    if (!message || !block) return;
    if (action === 'copy') { await vscode.env.clipboard.writeText(block.code); void vscode.window.setStatusBarMessage('Copied.', 1500); return; }
    if (action === 'insert') {
      const editor = this.editor();
      if (!editor || isProtectedPath(vscode.workspace.asRelativePath(editor.document.uri, false), this.deps.excludes())) { void vscode.window.showWarningMessage('Open a (non-secret) file and place the cursor where the code should go.'); return; }
      await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, selection: editor.selection });
      await editor.edit((builder) => builder.insert(editor.selection.active, block.code));
      return;
    }
    if (action === 'apply') { await this.applyBlock(block.code, isDiffBlock(block)); return; }
    if (action === 'run') {
      const command = commandText(block);
      if (!command) return;
      const strict = message.kind === 'deploy' || command.includes('\n');
      const ok = await confirmRun(command, message.kind === 'deploy' ? 'Run this documented deploy command?' : 'Run this command in a terminal?', { strict });
      if (!ok) return;
      await runInTerminal(command, this.gitCwd(), false);
      return;
    }
    if (action === 'commit') await this.commitWith(block.code);
  }

  /** "Apply": a unified diff is planned per file; any other code replaces the selection (or the whole file) after a diff review. */
  private async applyBlock(code: string, asDiff: boolean): Promise<void> {
    const excludes = this.deps.excludes();
    let planned: PlannedChange[];
    if (asDiff) {
      planned = await planFromUnifiedDiff(code, (path) => this.readText(path), excludes);
    } else {
      const editor = this.editor();
      if (!editor) { void vscode.window.showWarningMessage('Open the file you want to change first.'); return; }
      const rel = vscode.workspace.asRelativePath(editor.document.uri, false).replace(/\\/g, '/');
      if (isProtectedPath(rel, excludes)) { void vscode.window.showWarningMessage('JARVIS never edits secret or excluded files.'); return; }
      const before = editor.document.getText();
      const start = editor.document.offsetAt(editor.selection.start);
      const end = editor.document.offsetAt(editor.selection.end);
      const after = replaceRange(before, start, end, code);
      planned = [{ path: rel, action: 'modify', before, after }];
    }
    await this.reviewAndApply(planned, []);
  }

  private async reviewEditsOf(messageId: string): Promise<void> {
    const message = this.findMessage(messageId);
    if (!message) return;
    const parsed = parseEditPlan(message.content);
    if (!parsed.plan) { void vscode.window.showWarningMessage(parsed.error ?? 'No proposal found.'); return; }
    const planned = await planChanges(parsed.plan, (path) => this.readText(path), this.deps.excludes());
    await this.reviewAndApply(planned, parsed.plan.plan);
    if (parsed.plan.commands.length) void vscode.window.showInformationMessage('The proposal also suggested commands. Use Agent mode if you want JARVIS to run them one by one with your approval.');
  }

  private async reviewAndApply(planned: PlannedChange[], plan: string[]): Promise<void> {
    if (!planned.length) { void vscode.window.showWarningMessage('Nothing to apply.'); return; }
    const accepted = new Set(await reviewChanges(this.deps.docs, planned, plan));
    const toApply = planned.filter((c) => !c.error && accepted.has(c.path) && !isProtectedPath(c.path, this.deps.excludes()));
    if (!toApply.length) return;
    await this.applyChanges(toApply);
  }

  private async applyChanges(changes: PlannedChange[]): Promise<void> {
    const byRoot = new Map<string, PlannedChange[]>();
    for (const change of changes) {
      const location = this.resolveRel(change.path);
      if (!location) continue;
      byRoot.set(location.root, [...(byRoot.get(location.root) ?? []), { ...change, path: location.rel }]);
    }
    for (const [root, group] of byRoot) {
      const ok = await applyPlannedChanges(root, group);
      void (ok ? vscode.window.setStatusBarMessage(`JARVIS applied ${group.length} file change(s). Review and save, or undo.`, 4000) : vscode.window.showErrorMessage('VS Code refused the edit.'));
    }
  }

  // ---------------------------------------------------------------- agent mode
  private async runAgentTask(convId: string, task: string, chips: ChipState): Promise<void> {
    const key = await this.requireKey(convId);
    if (!key) return;
    const { text, mentions } = parseMentions(task);
    const gathered = await this.gather(text, chips, mentions, true);
    const history = this.deps.conversations.history(convId);
    const cwd = this.gitCwd();
    const maxFix = Math.min(5, Math.max(1, this.cfg().get<number>('agent.maxFixIterations', DEFAULT_AGENT_LIMITS.maxFixIterations)));
    let first = true;
    const result = await runAgent(text || task, {
      ask: async (prompt) => {
        if (!first) this.add(convId, { role: 'user', content: prompt.split('\n')[0]!.slice(0, 200), kind: 'notice' });
        const reply = await this.stream(convId, key, { text: prompt, mode: 'agent', history: first ? history : this.deps.conversations.history(convId), context: gathered.payload }, { agent: true });
        first = false;
        if (reply === undefined) throw new Error('The model did not answer.');
        return reply;
      },
      planChanges: (plan) => planChanges(plan, (path) => this.readText(path), this.deps.excludes()),
      reviewChanges: (changes, plan) => reviewChanges(this.deps.docs, changes, plan.plan),
      applyChanges: (changes) => this.applyChanges(changes),
      approveCommand: async (command, info) => {
        const risk = riskNote(command.command);
        const detail = `${info.dangerous && risk ? risk + '\n\n' : ''}${command.command}\n\n${command.reason}`;
        const choice = await vscode.window.showWarningMessage(`JARVIS agent wants to run command ${info.ordinal}.`, { modal: true, detail }, 'Run in terminal', 'Skip');
        return choice === 'Run in terminal';
      },
      runCommand: (command) => runInTerminal(command, cwd, true),
      excludes: () => this.deps.excludes(),
      report: (message) => this.notice(convId, message),
    }, { ...DEFAULT_AGENT_LIMITS, maxFixIterations: maxFix });
    const summary = [
      `Agent finished: **${result.status}** after ${result.modelCalls} model call(s).`,
      result.applied.length ? `Applied: ${result.applied.join(', ')}` : 'No files were changed.',
      result.commandsRun.length ? `Ran: ${result.commandsRun.map((c) => '`' + c + '`').join(', ')}` : '',
      result.skippedCommands.length ? `Skipped: ${result.skippedCommands.map((c) => '`' + c + '`').join(', ')}` : '',
      result.status === 'no-plan' ? 'The model did not return a change plan, so nothing was proposed.' : '',
    ].filter(Boolean).join('\n\n');
    this.notice(convId, summary);
  }

  // ---------------------------------------------------------------- project profile (workspace learning)
  private profileUri(): vscode.Uri | undefined {
    const root = this.roots()[0];
    return root ? vscode.Uri.file(join(root, PROFILE_FILE)) : undefined;
  }

  private async readProfile(): Promise<ProjectProfile | undefined> {
    const uri = this.profileUri();
    if (!uri) return undefined;
    try { return validateProfile(JSON.parse(await fs.readFile(uri.fsPath, 'utf8'))).profile; } catch { return undefined; }
  }

  /** Derives the profile from the local index and opens it for the user to view and edit. Nothing is sent. */
  async buildProfile(): Promise<void> {
    const root = this.roots()[0];
    const uri = this.profileUri();
    if (!root || !uri) { void vscode.window.showWarningMessage('Open a workspace folder first.'); return; }
    const index = this.deps.index.indexFor(root);
    if (!index.stats().files) await this.deps.index.refreshAll();
    const symbols = index.filePaths().flatMap((path) => (index.fileInfo(path)?.symbols ?? []).map((s) => ({ ...s, path })));
    const profile = await deriveProfile({ workspace: root.split(/[\\/]/).pop() ?? 'workspace', files: index.filePaths(), symbols, excludes: this.deps.excludes(), readText: (path) => this.readText(path, 200_000) });
    await fs.mkdir(join(root, '.jarvis'), { recursive: true });
    await fs.writeFile(uri.fsPath, JSON.stringify(profile, null, 2) + '\n', 'utf8');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    void vscode.window.showInformationMessage('Project profile saved to .jarvis/project-profile.json. Edit it freely. Nothing is sent to JARVIS until you run "JARVIS: Send project profile to JARVIS".');
  }

  /** Sends the (possibly edited) profile as ONE pending episode; the owner approves it in Studio or it is never learned. */
  async sendProfile(): Promise<void> {
    const profile = await this.readProfile();
    if (!profile) { void vscode.window.showWarningMessage('No valid profile found. Run "JARVIS: Build project profile" first.'); return; }
    const episode = profileToEpisode(profile);
    const choice = await vscode.window.showInformationMessage('Send this project profile to JARVIS as a pending item?', { modal: true, detail: `${profileToText(profile)}\n\nNo source code is included. The owner must approve it in JARVIS Studio (Learning) before it is used.` }, 'Send as pending');
    if (choice !== 'Send as pending') return;
    const queued = await this.deps.submitEpisode(episode);
    void (queued
      ? vscode.window.showInformationMessage('Profile queued. It stays pending until you approve it in JARVIS Studio.')
      : vscode.window.showWarningMessage('Profile not sent: capture is paused or no ingest key is set ("JARVIS: Set ingest key").'));
  }

  async showCommands(): Promise<void> {
    const picked = await vscode.window.showQuickPick(this.deps.registry.list().map((c) => ({ label: '/' + c.id, description: c.source === 'custom' ? 'custom' : '', detail: c.description })), { placeHolder: 'JARVIS slash commands' });
    if (picked) { this.post({ type: 'prefill', text: picked.label + ' ' }); }
  }
}
