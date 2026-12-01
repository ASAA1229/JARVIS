/**
 * Minimal .gitignore matcher (the subset of the git rules that matters for walking a workspace):
 * comments, negation (!), directory-only (trailing /), anchoring (leading / or inner /), *, ?, ** and character classes.
 * Rules from a nested .gitignore apply relative to that directory. Last matching rule wins.
 */

interface Rule { regex: RegExp; negate: boolean; dirOnly: boolean }

function globToRegex(glob: string, anchored: boolean): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const prevSlash = i === 0 || glob[i - 1] === '/';
        const nextSlash = glob[i + 2] === '/';
        if (prevSlash && nextSlash) { out += '(?:.*/)?'; i += 2; continue; }
        out += '.*'; i += 1; continue;
      }
      out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if (ch === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) out += '\\[';
      else { out += '[' + glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = end; }
    } else if (ch === '\\' && i + 1 < glob.length) { out += glob[i + 1]!.replace(/[.+^${}()|[\]\\*?]/g, '\\$&'); i += 1; }
    else out += ch.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${out}$`);
}

export class GitIgnore {
  private readonly rules: Rule[] = [];

  constructor(contents: string) {
    for (const rawLine of contents.replace(/\r\n/g, '\n').split('\n')) {
      let line = rawLine.replace(/(?<!\\)\s+$/, '');
      if (!line || line.startsWith('#')) continue;
      let negate = false;
      if (line.startsWith('!')) { negate = true; line = line.slice(1); }
      let dirOnly = false;
      if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
      if (!line) continue;
      const anchored = line.includes('/');
      line = line.replace(/^\//, '');
      this.rules.push({ regex: globToRegex(line, anchored), negate, dirOnly });
    }
  }

  /** Returns true (ignored), false (explicitly re-included) or undefined (no rule matched). */
  test(relativePath: string, isDirectory: boolean): boolean | undefined {
    let result: boolean | undefined;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDirectory) continue;
      if (rule.regex.test(relativePath)) result = !rule.negate;
    }
    return result;
  }
}

/** A stack of .gitignore files from the root down to the current directory. */
export class IgnoreStack {
  private readonly layers: Array<{ base: string; ignore: GitIgnore }> = [];

  with(base: string, contents: string): IgnoreStack {
    const next = new IgnoreStack();
    next.layers.push(...this.layers, { base, ignore: new GitIgnore(contents) });
    return next;
  }

  /** `path` is workspace-root relative with forward slashes. A directory ignored at any level hides its children. */
  isIgnored(path: string, isDirectory: boolean): boolean {
    let ignored = false;
    for (const layer of this.layers) {
      if (layer.base && !path.startsWith(layer.base + '/')) continue;
      const relative = layer.base ? path.slice(layer.base.length + 1) : path;
      const verdict = layer.ignore.test(relative, isDirectory);
      if (verdict !== undefined) ignored = verdict;
    }
    return ignored;
  }
}
