/**
 * Owner-approved project folder connector. Only folders the owner explicitly approved are read;
 * symlinks are never followed out of the folder, dotfiles / dependency directories / files that look
 * like secrets (.env, tokens, keys, certificates) are skipped, and counts and sizes are bounded.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { RagError } from '../types.js';

export const FOLDER_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.json', '.csv', '.docx', '.pdf']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv', 'target', 'out']);
const SECRET_NAME = /(^\.env)|^tokens?\.|[._-]tokens?\.(txt|json|ya?ml|env)$|secret|credential|password|passwd|\.pem$|\.key$|\.pfx$|\.p12$|id_rsa|id_ed25519|\.kdbx$|\.npmrc$|auth\.json$|service-account/i;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.cs', '.c', '.h', '.cpp', '.hpp', '.kt', '.swift', '.rb', '.php', '.sh', '.ps1', '.sql', '.css', '.yml', '.yaml', '.toml']);

/** Minimal .gitignore matcher (no negation): enough to keep ignored build output and local files out of the index. */
export function parseGitignore(text: string): Array<(relPath: string, isDir: boolean) => boolean> {
  const rules: Array<(relPath: string, isDir: boolean) => boolean> = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith('/') || line.slice(0, -1).includes('/');
    line = line.replace(/^\//, '');
    const body = line.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '<<DS>>').replace(/\*\*/g, '<<D>>')
      .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/<<DS>>/g, '(?:.*/)?').replace(/<<D>>/g, '.*');
    const re = new RegExp((anchored ? '^' : '(?:^|/)') + body + '(?:/.*)?$');
    rules.push((rel, isDir) => re.test(rel) && (!dirOnly || isDir || rel.includes('/')));
  }
  return rules;
}

export function looksLikeSecretFile(name: string): boolean { return SECRET_NAME.test(name); }

/** Validate a folder the owner wants to approve: absolute, existing, not a drive/filesystem root. */
export function validateApprovedFolder(folder: string): string {
  if (typeof folder !== 'string' || !isAbsolute(folder)) throw new RagError('Approved folders must be absolute paths.', 'invalid_config');
  const full = resolve(folder);
  if (parse(full).root === full) throw new RagError('A drive or filesystem root cannot be approved as a project folder.', 'invalid_config');
  let real: string;
  try { real = realpathSync(full); } catch { throw new RagError('Folder does not exist.', 'invalid_config'); }
  if (!statSync(real).isDirectory()) throw new RagError('Path is not a folder.', 'invalid_config');
  if (parse(real).root === real) throw new RagError('A drive or filesystem root cannot be approved as a project folder.', 'invalid_config');
  return real;
}

export interface FolderFile { absolute: string; relative: string; size: number; mtimeMs: number }

export function listFolderFiles(approvedFolder: string, options: { extensions?: Set<string>; gitignore?: boolean } = {}): { files: FolderFile[]; skipped: number } {
  const root = validateApprovedFolder(approvedFolder);
  const extensions = options.extensions ?? FOLDER_EXTENSIONS;
  const ignoreFile = join(root, '.gitignore');
  const ignored = options.gitignore && existsSync(ignoreFile) ? parseGitignore(readFileSync(ignoreFile, 'utf8')) : [];
  const files: FolderFile[] = [];
  let skipped = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || files.length >= MAX_FILES) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= MAX_FILES) { skipped++; continue; }
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) { skipped++; continue; }
      const rel = relative(root, full).split(sep).join('/');
      if (ignored.some((rule) => rule(rel, entry.isDirectory()))) { skipped++; continue; }
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      const ext = entry.name.includes('.') ? entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase() : '';
      if (!extensions.has(ext) || looksLikeSecretFile(entry.name)) { skipped++; continue; }
      const info = lstatSync(full);
      if (info.size === 0 || info.size > MAX_FILE_BYTES) { skipped++; continue; }
      files.push({ absolute: full, relative: relative(root, full).split(sep).join('/'), size: info.size, mtimeMs: info.mtimeMs });
    }
  };
  walk(root, 0);
  return { files, skipped };
}

/** True when the file is (after resolving links) inside one of the approved folders. */
export function isInsideApproved(file: string, approved: string[]): boolean {
  let real: string;
  try { real = realpathSync(file); } catch { return false; }
  return approved.some((folder) => {
    try { const r = realpathSync(folder); return real.startsWith(r.endsWith(sep) ? r : r + sep); } catch { return false; }
  });
}
