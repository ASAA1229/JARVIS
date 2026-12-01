/**
 * Unified diff parsing and application (E3:D4.20). Pure: no vscode and no file system. Model-written diffs often
 * have wrong line numbers, so each hunk is located by matching its context/removed lines, nearest to the stated
 * position first. A hunk that cannot be matched fails the whole file; nothing is ever half applied.
 */

export interface Hunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }
export interface FilePatch { oldPath: string | undefined; newPath: string | undefined; hunks: Hunk[]; isNew: boolean; isDelete: boolean }

const stripPrefix = (path: string) => path.replace(/^"|"$/g, '').replace(/^[ab]\//, '').replace(/\t.*$/, '');

export function parseUnifiedDiff(text: string): FilePatch[] {
  const patches: FilePatch[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let current: FilePatch | undefined;
  let hunk: Hunk | undefined;
  let remainOld = 0;
  let remainNew = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (hunk && (remainOld > 0 || remainNew > 0)) {
      const first = line[0];
      if (first === '\\') continue; // "\ No newline at end of file"
      if (first === '+' ) { hunk.lines.push(line); remainNew -= 1; continue; }
      if (first === '-') { hunk.lines.push(line); remainOld -= 1; continue; }
      if (first === ' ' || line === '') { hunk.lines.push(line === '' ? ' ' : line); remainOld -= 1; remainNew -= 1; continue; }
      // Count mismatch from a sloppy model: stop the hunk here.
      remainOld = 0; remainNew = 0;
    }
    if (line.startsWith('--- ')) {
      const next = lines[i + 1] ?? '';
      if (next.startsWith('+++ ')) {
        const oldRaw = line.slice(4).trim();
        const newRaw = next.slice(4).trim();
        current = {
          oldPath: oldRaw === '/dev/null' ? undefined : stripPrefix(oldRaw),
          newPath: newRaw === '/dev/null' ? undefined : stripPrefix(newRaw),
          hunks: [], isNew: oldRaw === '/dev/null', isDelete: newRaw === '/dev/null',
        };
        patches.push(current);
        hunk = undefined;
        i += 1;
        continue;
      }
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header && current) {
      hunk = {
        oldStart: Number(header[1]), oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]), newLines: header[4] === undefined ? 1 : Number(header[4]), lines: [],
      };
      remainOld = hunk.oldLines;
      remainNew = hunk.newLines;
      current.hunks.push(hunk);
    }
  }
  return patches.filter((patch) => patch.hunks.length > 0 || patch.isNew || patch.isDelete);
}

export type ApplyResult = { ok: true; text: string } | { ok: false; error: string };

const sameLine = (a: string, b: string) => a.replace(/\s+$/, '') === b.replace(/\s+$/, '');

function findHunk(source: string[], expected: string[], hint: number): number {
  if (!expected.length) return Math.min(Math.max(hint, 0), source.length);
  const matchesAt = (at: number) => {
    if (at < 0 || at + expected.length > source.length) return false;
    for (let k = 0; k < expected.length; k += 1) if (!sameLine(source[at + k]!, expected[k]!)) return false;
    return true;
  };
  for (let distance = 0; distance <= Math.max(source.length, hint); distance += 1) {
    if (matchesAt(hint + distance)) return hint + distance;
    if (distance && matchesAt(hint - distance)) return hint - distance;
  }
  return -1;
}

export function applyHunks(original: string, hunks: readonly Hunk[]): ApplyResult {
  const crlf = original.includes('\r\n');
  const normalised = crlf ? original.replace(/\r\n/g, '\n') : original;
  const source = normalised.split('\n');
  let offset = 0;
  let index = 0;
  for (const hunk of hunks) {
    index += 1;
    const expected = hunk.lines.filter((line) => line[0] !== '+').map((line) => line.slice(1));
    const replacement = hunk.lines.filter((line) => line[0] !== '-').map((line) => line.slice(1));
    const hint = Math.max(hunk.oldStart - 1 + offset, 0);
    const at = findHunk(source, expected, hint);
    if (at < 0) return { ok: false, error: `Hunk ${index} does not match the current file (context not found).` };
    source.splice(at, expected.length, ...replacement);
    offset += replacement.length - expected.length;
  }
  const result = source.join('\n');
  return { ok: true, text: crlf ? result.replace(/\n/g, '\r\n') : result };
}

/** New-file content from an all-additions diff (--- /dev/null). */
export function contentOfNewFile(patch: FilePatch): string {
  const lines = patch.hunks.flatMap((hunk) => hunk.lines.filter((line) => line[0] === '+').map((line) => line.slice(1)));
  return lines.join('\n') + (lines.length ? '\n' : '');
}
