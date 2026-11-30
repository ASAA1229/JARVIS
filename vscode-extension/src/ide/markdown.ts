/**
 * Code-block extraction shared by the host (which acts on blocks) and mirrored by the webview (which renders them).
 * The webview only sends a message id and block index; the host re-extracts the block from its own stored copy, so the
 * webview can never name arbitrary code to insert, apply or run.
 */

export interface CodeBlock { index: number; lang: string; code: string }

const FENCE = /```([^\n`]*)\n([\s\S]*?)```/g;

export function extractCodeBlocks(markdown: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  for (const match of markdown.matchAll(FENCE)) {
    blocks.push({ index: blocks.length, lang: (match[1] ?? '').trim().split(/\s+/)[0]!.toLowerCase(), code: match[2]!.replace(/\n$/, '') });
  }
  return blocks;
}

export const SHELL_LANGS = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'terminal']);
export const isShellBlock = (block: CodeBlock) => SHELL_LANGS.has(block.lang);
export const isDiffBlock = (block: CodeBlock) => block.lang === 'diff' || block.lang === 'patch' || /^--- .+\n\+\+\+ .+/m.test(block.code);
export const isEditsBlock = (block: CodeBlock) => block.lang === 'jarvis-edits';

/** The command text of a shell block (skips blanks, comments and prompt characters); undefined when empty. */
export function commandText(block: CodeBlock): string | undefined {
  const lines = block.code.split('\n').map((line) => line.replace(/^\s*(\$|PS [^>]*>|>)\s+/, '').trim()).filter((line) => line && !line.startsWith('#'));
  return lines.length ? lines.join('\n').slice(0, 2000) : undefined;
}
