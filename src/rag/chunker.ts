/**
 * Structure-aware chunker. The text is split into blocks (headings, fenced code, paragraphs, list
 * runs); blocks are packed into chunks up to maxChars. A heading starts a new chunk and sets the
 * `section` label (its heading path). Code fences are kept whole when they fit. An oversize
 * paragraph is split on sentence boundaries, an oversize code block on line boundaries.
 * Consecutive chunks in the same section carry `overlap` characters of the previous chunk's tail
 * (cut at a word boundary) so a fact split at a boundary is still retrievable.
 */
import { normalizeNewlines } from './text.js';
import { RagError } from './types.js';

export interface TextChunk {
  text: string;
  section?: string | undefined;
  page?: number | undefined;
}

export interface ChunkerOptions { maxChars?: number; overlap?: number; maxChunks?: number }

type Block = { kind: 'heading' | 'code' | 'para'; text: string; level?: number; page?: number };

const FORM_FEED = '\f';

function parseBlocks(input: string): Block[] {
  const lines = normalizeNewlines(input).split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  let page = 1;
  const flush = () => {
    const text = para.join('\n').trim();
    if (text) blocks.push({ kind: 'para', text, page });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.includes(FORM_FEED)) {
      flush();
      page += line.split(FORM_FEED).length - 1;
      line = line.split(FORM_FEED).join('');
    }
    const fence = /^\s{0,3}(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const marker = fence[1]!;
      const body = [line];
      let j = i + 1;
      for (; j < lines.length; j++) {
        body.push(lines[j]!);
        if (lines[j]!.trim().startsWith(marker)) break;
      }
      blocks.push({ kind: 'code', text: body.join('\n'), page });
      i = j;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', text: heading[2]!.trim(), level: heading[1]!.length, page });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    // A list or table starting after prose begins a new block so list runs stay together.
    const startsList = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    const prevIsList = para.length > 0 && /^\s*(?:[-*+]|\d+[.)])\s+/.test(para[para.length - 1]!);
    if (para.length && startsList !== prevIsList && !/^\s+\S/.test(line)) flush();
    para.push(line);
  }
  flush();
  return blocks;
}

function splitSentences(text: string, max: number): string[] {
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(\[])|\n/).map((part) => part.trim()).filter(Boolean);
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    if (part.length > max) {
      if (current) { out.push(current); current = ''; }
      // No sentence breaks: split at word boundaries (hard cut only for a single giant token).
      let rest = part;
      while (rest.length > max) {
        let cut = rest.lastIndexOf(' ', max);
        if (cut < max * 0.5) cut = max;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) out.push(rest);
      continue;
    }
    if (current && current.length + 1 + part.length > max) { out.push(current); current = part; }
    else current = current ? current + ' ' + part : part;
  }
  if (current) out.push(current);
  return out;
}

function splitCode(text: string, max: number): string[] {
  const lines = text.split('\n');
  const out: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > max && current.length) { out.push(current.join('\n')); current = []; size = 0; }
    current.push(line.slice(0, max));
    size += Math.min(line.length, max) + 1;
  }
  if (current.length) out.push(current.join('\n'));
  return out;
}

function tailForOverlap(text: string, overlap: number): string {
  if (overlap <= 0 || text.length <= overlap) return '';
  const tail = text.slice(text.length - overlap);
  const space = tail.search(/\s/);
  return (space > 0 && space < tail.length - 1 ? tail.slice(space + 1) : tail).trim();
}

export function chunkText(input: string, options: ChunkerOptions = {}): TextChunk[] {
  const max = Math.max(200, options.maxChars ?? 1200);
  const overlap = Math.min(Math.max(0, options.overlap ?? 150), Math.floor(max / 3));
  const maxChunks = options.maxChunks ?? 2000;
  const blocks = parseBlocks(input);
  const chunks: TextChunk[] = [];
  const stack: Array<{ level: number; text: string }> = [];
  let buffer: string[] = [];
  let bufferLen = 0;
  let bufferSection: string | undefined;
  let bufferPage: number | undefined;
  let lastWasOverlap = false;

  const sectionLabel = () => (stack.length ? stack.map((item) => item.text).join(' > ') : undefined);
  const flush = () => {
    const text = buffer.join('\n\n').trim();
    if (text && !(lastWasOverlap && buffer.length === 1)) chunks.push({ text, section: bufferSection, ...(bufferPage ? { page: bufferPage } : {}) });
    buffer = []; bufferLen = 0; lastWasOverlap = false;
  };
  const startBuffer = (section: string | undefined, page: number | undefined, carry: string) => {
    bufferSection = section; bufferPage = page;
    if (carry) { buffer.push(carry); bufferLen = carry.length; lastWasOverlap = true; }
  };
  const add = (text: string, page: number | undefined) => {
    const section = sectionLabel();
    if (buffer.length && bufferLen + 2 + text.length > max) {
      const previous = buffer.join('\n\n');
      const carry = section === bufferSection ? tailForOverlap(previous, overlap) : '';
      flush();
      startBuffer(section, page, carry);
    }
    if (!buffer.length) startBuffer(section, page, '');
    buffer.push(text); bufferLen += text.length + 2; lastWasOverlap = false;
    if (chunks.length > maxChunks) throw new RagError('Document exceeds the maximum safe chunk count.', 'invalid_input');
  };

  for (const block of blocks) {
    if (block.kind === 'heading') {
      flush();
      while (stack.length && stack[stack.length - 1]!.level >= (block.level ?? 1)) stack.pop();
      stack.push({ level: block.level ?? 1, text: block.text });
      // Keep the heading text in the chunk so the section title is searchable.
      add('#'.repeat(block.level ?? 1) + ' ' + block.text, block.page);
      continue;
    }
    const pieces = block.text.length <= max ? [block.text] : block.kind === 'code' ? splitCode(block.text, max) : splitSentences(block.text, max);
    for (const piece of pieces) add(piece, block.page);
  }
  flush();
  if (chunks.length > maxChunks) throw new RagError('Document exceeds the maximum safe chunk count.', 'invalid_input');
  return chunks;
}
