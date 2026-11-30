/**
 * Structured edit plans for agent mode and scaffolding commands (E3:D4.20). The model answers with a `jarvis-edits`
 * JSON block (plan, file edits, optional commands). This module parses and validates it and turns it into concrete
 * before/after file contents. It never touches the disk or the editor: applying happens only after the user accepts.
 */
import { applyHunks, contentOfNewFile, parseUnifiedDiff } from './unified';
import { isProtectedPath, safeRelativePath } from '../safety';

export type FileEdit =
  | { path: string; action: 'modify'; changes: Array<{ find: string; replace: string }> }
  | { path: string; action: 'create'; content: string }
  | { path: string; action: 'delete' };
export interface ProposedCommand { command: string; reason: string }
export interface EditPlan { plan: string[]; edits: FileEdit[]; commands: ProposedCommand[] }

export const PLAN_LIMITS = { files: 30, changesPerFile: 40, contentChars: 400_000, commands: 8, planSteps: 20 } as const;

export interface PlannedChange {
  path: string;
  action: 'modify' | 'create' | 'delete';
  before: string | undefined;
  after: string | undefined;
  /** Set when this change cannot be applied; such changes are shown but cannot be accepted. */
  error?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The JSON text of the last ```jarvis-edits block in a reply (or undefined). */
export function extractEditsBlock(markdown: string): string | undefined {
  const matches = [...markdown.matchAll(/```jarvis-edits[^\n]*\n([\s\S]*?)```/g)];
  return matches.length ? matches[matches.length - 1]![1]!.trim() : undefined;
}

export function parseEditPlan(markdownOrJson: string): { plan?: EditPlan; error?: string } {
  const text = extractEditsBlock(markdownOrJson) ?? markdownOrJson.trim();
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { error: 'The reply did not contain a valid jarvis-edits JSON block.' }; }
  if (!isObject(raw)) return { error: 'The edit plan must be a JSON object.' };
  const plan = Array.isArray(raw['plan']) ? raw['plan'].filter((step): step is string => typeof step === 'string').slice(0, PLAN_LIMITS.planSteps).map((step) => step.slice(0, 300)) : [];
  const editsRaw = Array.isArray(raw['edits']) ? raw['edits'] : [];
  if (editsRaw.length > PLAN_LIMITS.files) return { error: `The plan changes more than ${PLAN_LIMITS.files} files; ask for a smaller change.` };
  const edits: FileEdit[] = [];
  for (const item of editsRaw) {
    if (!isObject(item) || typeof item['path'] !== 'string') return { error: 'Every edit needs a path.' };
    const path = safeRelativePath(item['path']);
    if (!path) return { error: `Unsafe or invalid path in the plan: ${String(item['path']).slice(0, 80)}` };
    if (edits.some((edit) => edit.path === path)) return { error: `The plan edits ${path} twice.` };
    if (item['action'] === 'create') {
      if (typeof item['content'] !== 'string' || item['content'].length > PLAN_LIMITS.contentChars) return { error: `Invalid content for ${path}.` };
      edits.push({ path, action: 'create', content: item['content'] });
    } else if (item['action'] === 'delete') {
      edits.push({ path, action: 'delete' });
    } else if (item['action'] === 'modify') {
      const changes = Array.isArray(item['changes']) ? item['changes'] : [];
      if (!changes.length || changes.length > PLAN_LIMITS.changesPerFile) return { error: `Edit of ${path} needs between 1 and ${PLAN_LIMITS.changesPerFile} changes.` };
      const parsed: Array<{ find: string; replace: string }> = [];
      for (const change of changes) {
        if (!isObject(change) || typeof change['find'] !== 'string' || typeof change['replace'] !== 'string' || !change['find'] || change['find'].length > PLAN_LIMITS.contentChars) {
          return { error: `Edit of ${path} has an invalid change.` };
        }
        parsed.push({ find: change['find'], replace: change['replace'] });
      }
      edits.push({ path, action: 'modify', changes: parsed });
    } else return { error: `Unknown action for ${path}.` };
  }
  const commands: ProposedCommand[] = [];
  if (Array.isArray(raw['commands'])) {
    for (const item of raw['commands'].slice(0, PLAN_LIMITS.commands)) {
      if (isObject(item) && typeof item['command'] === 'string' && item['command'].trim() && item['command'].length <= 500 && !item['command'].includes('\n')) {
        commands.push({ command: item['command'].trim(), reason: typeof item['reason'] === 'string' ? item['reason'].slice(0, 300) : '' });
      }
    }
  }
  if (!edits.length && !commands.length) return { error: 'The plan contains no edits or commands.' };
  return { plan: { plan, edits, commands } };
}

export type ReadFile = (path: string) => Promise<string | undefined>;

/** Applies find/replace changes; each `find` must match exactly once. */
export function applyChanges(original: string, changes: ReadonlyArray<{ find: string; replace: string }>): { ok: true; text: string } | { ok: false; error: string } {
  const crlf = original.includes('\r\n');
  let text = crlf ? original.replace(/\r\n/g, '\n') : original;
  for (const [index, change] of changes.entries()) {
    const find = change.find.replace(/\r\n/g, '\n');
    const first = text.indexOf(find);
    if (first < 0) return { ok: false, error: `Change ${index + 1}: the text to replace was not found in the file.` };
    if (text.indexOf(find, first + 1) >= 0) return { ok: false, error: `Change ${index + 1}: the text to replace occurs more than once.` };
    text = text.slice(0, first) + change.replace.replace(/\r\n/g, '\n') + text.slice(first + find.length);
  }
  return { ok: true, text: crlf ? text.replace(/\n/g, '\r\n') : text };
}

/** Resolves a plan to concrete before/after contents. Protected paths are rejected with an error, never planned. */
export async function planChanges(plan: EditPlan, readFile: ReadFile, excludes: readonly string[] = []): Promise<PlannedChange[]> {
  const planned: PlannedChange[] = [];
  for (const edit of plan.edits) {
    if (isProtectedPath(edit.path, excludes)) {
      planned.push({ path: edit.path, action: edit.action, before: undefined, after: undefined, error: 'This path is excluded or secret-bearing; JARVIS never edits it.' });
      continue;
    }
    const before = await readFile(edit.path);
    if (edit.action === 'create') {
      planned.push(before !== undefined
        ? { path: edit.path, action: 'create', before, after: undefined, error: 'The file already exists; the plan tried to create it.' }
        : { path: edit.path, action: 'create', before: undefined, after: edit.content });
    } else if (edit.action === 'delete') {
      planned.push(before === undefined
        ? { path: edit.path, action: 'delete', before, after: undefined, error: 'The file does not exist.' }
        : { path: edit.path, action: 'delete', before, after: undefined });
    } else if (before === undefined) {
      planned.push({ path: edit.path, action: 'modify', before, after: undefined, error: 'The file does not exist.' });
    } else {
      const result = applyChanges(before, edit.changes);
      planned.push(result.ok ? { path: edit.path, action: 'modify', before, after: result.text } : { path: edit.path, action: 'modify', before, after: undefined, error: result.error });
    }
  }
  return planned;
}

/** Same result shape for a ```diff block ("Apply as diff" on a unified diff). */
export async function planFromUnifiedDiff(diffText: string, readFile: ReadFile, excludes: readonly string[] = []): Promise<PlannedChange[]> {
  const planned: PlannedChange[] = [];
  for (const patch of parseUnifiedDiff(diffText).slice(0, PLAN_LIMITS.files)) {
    const rawPath = patch.newPath ?? patch.oldPath ?? '';
    const path = safeRelativePath(rawPath);
    if (!path) { planned.push({ path: rawPath.slice(0, 80) || '(unknown)', action: 'modify', before: undefined, after: undefined, error: 'Unsafe or missing path in the diff.' }); continue; }
    const action = patch.isNew ? 'create' : patch.isDelete ? 'delete' : 'modify';
    if (isProtectedPath(path, excludes)) { planned.push({ path, action, before: undefined, after: undefined, error: 'This path is excluded or secret-bearing; JARVIS never edits it.' }); continue; }
    const before = await readFile(path);
    if (patch.isNew) planned.push(before === undefined ? { path, action, before: undefined, after: contentOfNewFile(patch) } : { path, action, before, after: undefined, error: 'The file already exists.' });
    else if (before === undefined) planned.push({ path, action, before, after: undefined, error: 'The file does not exist.' });
    else if (patch.isDelete) planned.push({ path, action, before, after: undefined });
    else {
      const result = applyHunks(before, patch.hunks);
      planned.push(result.ok ? { path, action, before, after: result.text } : { path, action, before, after: undefined, error: result.error });
    }
  }
  return planned;
}

/** Replaces [start, end) of a document; used for "apply code block to selection". */
export function replaceRange(text: string, start: number, end: number, replacement: string): string {
  return text.slice(0, start) + replacement + text.slice(end);
}
