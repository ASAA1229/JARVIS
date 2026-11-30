/**
 * Local workspace index for JARVIS for VS Code (E3:D4.20). A keyword (BM25) index over line-window chunks:
 * no embeddings service, nothing leaves the machine. It respects .gitignore and the exclude settings, never reads
 * secret-bearing files, is refreshed incrementally on save and is capped in files, chunks and serialized size.
 * Chunk text is not stored in the index file; it is re-read from disk at query time (and redacted by callers).
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { IgnoreStack } from './gitignore';
import { isProtectedPath } from '../safety';

export interface IndexLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxChunksPerFile: number;
  maxTotalChunks: number;
  maxSerializedBytes: number;
  chunkLines: number;
  chunkOverlap: number;
  chunkChars: number;
}

export const DEFAULT_LIMITS: IndexLimits = {
  maxFiles: 4000, maxFileBytes: 200_000, maxChunksPerFile: 120, maxTotalChunks: 40_000, maxSerializedBytes: 12 * 1024 * 1024,
  chunkLines: 40, chunkOverlap: 6, chunkChars: 2400,
};

const ALWAYS_SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'out', 'dist', 'build', 'coverage', '.next', '.nuxt', '.venv', 'venv', '__pycache__', 'target', '.gradle', '.idea', '.vs', '.cache', '.turbo', 'bower_components']);
const BINARY_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'svgz', 'pdf', 'zip', 'gz', 'tgz', 'tar', 'rar', '7z', 'exe', 'dll', 'so', 'dylib', 'bin', 'class', 'jar', 'war', 'wasm', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'wav', 'ogg', 'onnx', 'pt', 'pb', 'sqlite', 'db', 'vsix', 'lock', 'map', 'enc', 'pyc', 'psd', 'xlsx', 'docx', 'pptx']);
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'but', 'you', 'all', 'can', 'has', 'have', 'its', 'our', 'out', 'use', 'new', 'get', 'set', 'var', 'let', 'const', 'return']);

export interface IndexedChunk { id: number; path: string; start: number; end: number; length: number }
export interface IndexedFile { mtimeMs: number; size: number; chunkIds: number[]; language: string; symbols: SymbolEntry[] }
export interface SymbolEntry { name: string; kind: string; line: number }
export interface SearchHit { path: string; start: number; end: number; score: number }
export interface IndexStats { files: number; chunks: number; terms: number; skipped: Record<string, number> }

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9_]+/)) {
    if (raw.length < 2 || raw.length > 60) continue;
    const lower = raw.toLowerCase();
    if (!STOP_WORDS.has(lower)) out.push(lower);
    // camelCase / snake_case parts, so "parseConfigFile" is found by "config".
    if (/[a-z][A-Z]|_/.test(raw)) {
      for (const part of raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_]+/)) {
        const p = part.toLowerCase();
        if (p.length >= 2 && p !== lower && !STOP_WORDS.has(p)) out.push(p);
      }
    }
  }
  return out;
}

const SYMBOL_PATTERNS: Array<[RegExp, string]> = [
  [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, 'function'],
  [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
  [/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, 'interface'],
  [/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, 'type'],
  [/^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, 'enum'],
  [/^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, 'function'],
  [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, 'function'],
  [/^\s*class\s+([A-Za-z_]\w*)/, 'class'],
  [/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, 'function'],
  [/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, 'function'],
  [/^\s*(?:pub\s+)?(?:struct|trait|enum)\s+([A-Za-z_]\w*)/, 'type'],
  [/^\s*(?:public|private|protected|internal|static|final|\s)+[\w<>[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [\w, ]+)?\{?\s*$/, 'method'],
];

export function extractSymbols(text: string, maxSymbols = 80): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 1) {
    const line = lines[i]!;
    if (line.length > 240) continue;
    for (const [pattern, kind] of SYMBOL_PATTERNS) {
      const match = pattern.exec(line);
      if (match?.[1] && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(match[1])) { symbols.push({ name: match[1], kind, line: i + 1 }); break; }
    }
  }
  return symbols;
}

const languageOf = (path: string) => (path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : '');
const looksBinary = (buffer: Buffer) => buffer.subarray(0, Math.min(buffer.length, 1024)).includes(0);

export function chunkText(text: string, limits: Pick<IndexLimits, 'chunkLines' | 'chunkOverlap' | 'chunkChars' | 'maxChunksPerFile'>): Array<{ start: number; end: number; text: string }> {
  const lines = text.split('\n');
  const chunks: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  while (start < lines.length && chunks.length < limits.maxChunksPerFile) {
    let end = start;
    let chars = 0;
    while (end < lines.length && end - start < limits.chunkLines && chars + lines[end]!.length + 1 <= limits.chunkChars) { chars += lines[end]!.length + 1; end += 1; }
    if (end === start) end = start + 1; // a single very long line
    const slice = lines.slice(start, end).join('\n').slice(0, limits.chunkChars);
    if (slice.trim()) chunks.push({ start: start + 1, end, text: slice });
    if (end >= lines.length) break;
    start = Math.max(end - limits.chunkOverlap, start + 1);
  }
  return chunks;
}

interface Serialized {
  version: 1;
  root: string;
  nextId: number;
  files: Record<string, IndexedFile>;
  chunks: IndexedChunk[];
  postings: Record<string, Array<[number, number]>>;
}

export interface IndexOptions { excludePaths?: () => readonly string[]; limits?: Partial<IndexLimits> }

export class WorkspaceIndex {
  readonly limits: IndexLimits;
  private files = new Map<string, IndexedFile>();
  private chunks = new Map<number, IndexedChunk>();
  private postings = new Map<string, Map<number, number>>();
  private nextId = 1;
  private totalLength = 0;
  private skipped: Record<string, number> = {};
  dirty = false;

  constructor(readonly root: string, private readonly options: IndexOptions = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  }

  private excludes(): readonly string[] { return this.options.excludePaths?.() ?? []; }
  private skip(reason: string) { this.skipped[reason] = (this.skipped[reason] ?? 0) + 1; }

  stats(): IndexStats { return { files: this.files.size, chunks: this.chunks.size, terms: this.postings.size, skipped: { ...this.skipped } }; }
  filePaths(): string[] { return [...this.files.keys()].sort(); }
  fileInfo(path: string): IndexedFile | undefined { return this.files.get(path); }
  hasFile(path: string): boolean { return this.files.has(path); }

  /** Full or incremental refresh: new/changed files are (re)indexed, unchanged ones are skipped, deleted ones are dropped. */
  async refresh(): Promise<{ added: number; updated: number; removed: number }> {
    this.skipped = {};
    const seen = new Set<string>();
    let added = 0;
    let updated = 0;
    const walk = async (relDir: string, ignore: IgnoreStack): Promise<void> => {
      let entries;
      try { entries = await fs.readdir(join(this.root, relDir), { withFileTypes: true }); } catch { return; }
      let stack = ignore;
      if (entries.some((entry) => entry.isFile() && entry.name === '.gitignore')) {
        try { stack = ignore.with(relDir, await fs.readFile(join(this.root, relDir, '.gitignore'), 'utf8')); } catch { /* unreadable ignore file: ignore it */ }
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) { this.skip('symlink'); continue; }
        if (entry.isDirectory()) {
          if (ALWAYS_SKIP_DIRS.has(entry.name)) { this.skip('excluded-dir'); continue; }
          if (isProtectedPath(rel, this.excludes()) || stack.isIgnored(rel, true)) { this.skip('ignored'); continue; }
          await walk(rel, stack);
        } else if (entry.isFile()) {
          if (isProtectedPath(rel, this.excludes())) { this.skip('protected'); continue; }
          if (stack.isIgnored(rel, false)) { this.skip('ignored'); continue; }
          if (BINARY_EXTENSIONS.has(languageOf(rel))) { this.skip('binary'); continue; }
          if (seen.size >= this.limits.maxFiles) { this.skip('file-cap'); continue; }
          const result = await this.indexFile(rel, false);
          if (result === 'added') added += 1; else if (result === 'updated') updated += 1;
          if (result !== 'skipped') seen.add(rel);
        }
      }
    };
    await walk('', new IgnoreStack());
    let removed = 0;
    for (const path of [...this.files.keys()]) if (!seen.has(path)) { this.removeFile(path); removed += 1; }
    if (added || updated || removed) this.dirty = true;
    return { added, updated, removed };
  }

  /** Re-index one file after a save (or drop it if it is now missing, protected or too large). */
  async updateFile(relativePath: string): Promise<'added' | 'updated' | 'removed' | 'unchanged' | 'skipped'> {
    const rel = relativePath.replace(/\\/g, '/');
    if (isProtectedPath(rel, this.excludes()) || !(await this.acceptsPath(rel))) {
      if (this.files.has(rel)) { this.removeFile(rel); this.dirty = true; }
      return 'skipped';
    }
    const result = await this.indexFile(rel, true);
    if (result === 'skipped' && this.files.has(rel)) { this.removeFile(rel); this.dirty = true; return 'removed'; }
    if (result === 'added' || result === 'updated') this.dirty = true;
    return result === 'skipped' ? 'skipped' : result;
  }

  /** Would the walker index this path? Applies the skip lists, binary extensions and every .gitignore on the way down. */
  async acceptsPath(rel: string): Promise<boolean> {
    const parts = rel.split('/');
    if (parts.slice(0, -1).some((part) => ALWAYS_SKIP_DIRS.has(part)) || BINARY_EXTENSIONS.has(languageOf(rel))) return false;
    let stack = new IgnoreStack();
    let dir = '';
    for (let i = 0; i < parts.length; i += 1) {
      try { stack = stack.with(dir, await fs.readFile(join(this.root, dir, '.gitignore'), 'utf8')); } catch { /* no .gitignore here */ }
      const current = dir ? `${dir}/${parts[i]}` : parts[i]!;
      if (stack.isIgnored(current, i < parts.length - 1)) return false;
      dir = current;
    }
    return true;
  }

  removePath(relativePath: string): void {
    const rel = relativePath.replace(/\\/g, '/');
    if (this.files.has(rel)) { this.removeFile(rel); this.dirty = true; }
  }

  private async indexFile(rel: string, force: boolean): Promise<'added' | 'updated' | 'unchanged' | 'skipped'> {
    const abs = join(this.root, rel);
    let stat;
    try { stat = await fs.stat(abs); } catch { return 'skipped'; }
    if (!stat.isFile()) return 'skipped';
    if (stat.size > this.limits.maxFileBytes) { this.skip('too-large'); return 'skipped'; }
    const existing = this.files.get(rel);
    if (!force && existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) return 'unchanged';
    if (this.chunks.size >= this.limits.maxTotalChunks && !existing) { this.skip('chunk-cap'); return 'skipped'; }
    let buffer: Buffer;
    try { buffer = await fs.readFile(abs); } catch { return 'skipped'; }
    if (looksBinary(buffer)) { this.skip('binary'); return 'skipped'; }
    const text = buffer.toString('utf8');
    if (existing) this.removeFile(rel);
    const pieces = chunkText(text, this.limits);
    const pathTokens = tokenize(rel);
    const ids: number[] = [];
    for (const piece of pieces) {
      if (this.chunks.size >= this.limits.maxTotalChunks) { this.skip('chunk-cap'); break; }
      const id = this.nextId++;
      const tokens = [...tokenize(piece.text), ...pathTokens];
      const counts = new Map<string, number>();
      for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
      for (const [term, count] of counts) {
        let posting = this.postings.get(term);
        if (!posting) { posting = new Map(); this.postings.set(term, posting); }
        posting.set(id, count);
      }
      this.chunks.set(id, { id, path: rel, start: piece.start, end: piece.end, length: tokens.length });
      this.totalLength += tokens.length;
      ids.push(id);
    }
    this.files.set(rel, { mtimeMs: stat.mtimeMs, size: stat.size, chunkIds: ids, language: languageOf(rel), symbols: extractSymbols(text) });
    return existing ? 'updated' : 'added';
  }

  private removeFile(rel: string): void {
    const file = this.files.get(rel);
    if (!file) return;
    const ids = new Set(file.chunkIds);
    for (const id of ids) { const chunk = this.chunks.get(id); if (chunk) this.totalLength -= chunk.length; this.chunks.delete(id); }
    for (const [term, posting] of this.postings) {
      for (const id of ids) posting.delete(id);
      if (!posting.size) this.postings.delete(term);
    }
    this.files.delete(rel);
  }

  /** BM25 ranking (k1=1.2, b=0.75) over chunks; ties broken by path for stable output. */
  search(query: string, limit = 8): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length || !this.chunks.size) return [];
    const n = this.chunks.size;
    const avg = this.totalLength / n || 1;
    const scores = new Map<number, number>();
    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const idf = Math.log(1 + (n - posting.size + 0.5) / (posting.size + 0.5));
      for (const [id, tf] of posting) {
        const chunk = this.chunks.get(id);
        if (!chunk) continue;
        const norm = tf * 2.2 / (tf + 1.2 * (1 - 0.75 + 0.75 * chunk.length / avg));
        scores.set(id, (scores.get(id) ?? 0) + idf * norm);
      }
    }
    return [...scores].map(([id, score]) => ({ chunk: this.chunks.get(id)!, score }))
      .sort((a, b) => b.score - a.score || a.chunk.path.localeCompare(b.chunk.path) || a.chunk.start - b.chunk.start)
      .slice(0, Math.max(1, Math.min(limit, 50)))
      .map(({ chunk, score }) => ({ path: chunk.path, start: chunk.start, end: chunk.end, score: Math.round(score * 1000) / 1000 }));
  }

  /** Reads a chunk's text from disk; protected paths and files that changed shape return undefined. */
  async readRange(path: string, start: number, end: number): Promise<string | undefined> {
    if (isProtectedPath(path, this.excludes())) return undefined;
    try {
      const text = await fs.readFile(join(this.root, path), 'utf8');
      return text.split('\n').slice(Math.max(start - 1, 0), end).join('\n');
    } catch { return undefined; }
  }

  findSymbols(name: string, limit = 10): Array<{ name: string; kind: string; path: string; line: number }> {
    const needle = name.toLowerCase();
    const exact: Array<{ name: string; kind: string; path: string; line: number }> = [];
    const partial: typeof exact = [];
    for (const [path, file] of this.files) {
      for (const symbol of file.symbols) {
        const lower = symbol.name.toLowerCase();
        if (lower === needle) exact.push({ ...symbol, path });
        else if (lower.includes(needle)) partial.push({ ...symbol, path });
      }
    }
    return [...exact, ...partial].slice(0, limit);
  }

  /** Files under a folder (workspace-relative), for @folder context. */
  filesUnder(folder: string, limit = 40): string[] {
    const prefix = folder.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
    return this.filePaths().filter((path) => !prefix || path.startsWith(prefix + '/')).slice(0, limit);
  }

  serialize(): string {
    const postings: Serialized['postings'] = {};
    for (const [term, posting] of this.postings) postings[term] = [...posting];
    const data: Serialized = { version: 1, root: this.root, nextId: this.nextId, files: Object.fromEntries(this.files), chunks: [...this.chunks.values()], postings };
    const text = JSON.stringify(data);
    if (text.length > this.limits.maxSerializedBytes) throw new Error('Workspace index is larger than the allowed size; not persisted.');
    return text;
  }

  /** Restores a persisted index. Returns false (and stays empty) for another root, version or corrupt data. */
  load(text: string): boolean {
    try {
      const data = JSON.parse(text) as Serialized;
      if (data.version !== 1 || data.root !== this.root) return false;
      this.files = new Map(Object.entries(data.files));
      this.chunks = new Map(data.chunks.map((chunk) => [chunk.id, chunk]));
      this.postings = new Map(Object.entries(data.postings).map(([term, list]) => [term, new Map(list)]));
      this.nextId = data.nextId;
      this.totalLength = data.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      for (const path of [...this.files.keys()]) if (isProtectedPath(path, this.excludes())) this.removeFile(path);
      return true;
    } catch {
      this.files = new Map(); this.chunks = new Map(); this.postings = new Map(); this.nextId = 1; this.totalLength = 0;
      return false;
    }
  }
}
