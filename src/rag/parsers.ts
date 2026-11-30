/**
 * File-to-text extraction for ingestion: PDF (via the existing DocumentParser), DOCX (OOXML zip
 * parsed here with node:zlib, no dependency), Markdown, TXT, HTML, JSON and CSV. Output is
 * Markdown-flavoured text (headings as "#", code as fences) that the chunker understands.
 */
import { inflateRawSync } from 'node:zlib';
import { DocumentParser } from '../memory/documentParser.js';
import { normalizeNewlines } from './text.js';
import { RagError } from './types.js';

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_TEXT_CHARS = 2_000_000;
export const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt', '.log', '.html', '.htm', '.json', '.csv'] as const;

export interface ParsedFile { text: string; format: string; pages?: number | undefined; title?: string | undefined }

// ---------------- DOCX ----------------

function safeCodePoint(code: number): string {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(code);
}

export function decodeEntities(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d{1,8});/g, (_, c: string) => safeCodePoint(Number(c)))
    .replace(/&#x([0-9a-f]{1,8});/gi, (_, c: string) => safeCodePoint(parseInt(c, 16)))
    .replace(/&amp;/g, '&');
}

/** Read one entry from a ZIP archive (stored or deflated), with size and structure limits. */
export function readZipEntry(buffer: Buffer, wanted: string, maxBytes = 8 * 1024 * 1024): Buffer | undefined {
  const minimum = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= minimum; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new RagError('DOCX archive directory is missing or malformed.', 'parse_error');
  const entries = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  let cursor = buffer.readUInt32LE(eocd + 16);
  if (entries > 10_000 || cursor + dirSize > eocd) throw new RagError('DOCX archive exceeds safe structural limits.', 'parse_error');
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new RagError('DOCX archive entry is malformed.', 'parse_error');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if ((flags & 1) !== 0) throw new RagError('Encrypted DOCX archives are not supported.', 'parse_error');
    if (uncompressed > maxBytes || (compressed > 0 && uncompressed > compressed * 200)) throw new RagError('DOCX part exceeds safe decompression limits.', 'parse_error');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new RagError('DOCX entry header is malformed.', 'parse_error');
    const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (start + compressed > buffer.length) throw new RagError('DOCX entry data is truncated.', 'parse_error');
    const raw = buffer.subarray(start, start + compressed);
    let out: Buffer;
    if (method === 0) out = Buffer.from(raw);
    else if (method === 8) {
      try { out = inflateRawSync(raw, { maxOutputLength: maxBytes }); } catch { throw new RagError('DOCX part is corrupt or exceeds safe decompression limits.', 'parse_error'); }
    } else throw new RagError('DOCX uses an unsupported compression method.', 'parse_error');
    if (out.length !== uncompressed) throw new RagError('DOCX part size validation failed.', 'parse_error');
    return out;
  }
  return undefined;
}

function paragraphToText(xml: string): { text: string; level: number } {
  const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(xml)?.[1] ?? '';
  const heading = /^(?:heading|Heading)\s*(\d)$/.exec(style) ?? (style.toLowerCase() === 'title' ? [style, '1'] : null);
  const text = [...xml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g)]
    .map((m) => (m[1] !== undefined ? decodeEntities(m[1]) : m[0].startsWith('<w:tab') ? '\t' : '\n')).join('');
  const isList = /<w:numPr>/.test(xml);
  return { text: (isList && !heading ? '- ' : '') + text.trim(), level: heading ? Math.min(6, Number(heading[1])) : 0 };
}

export function extractDocx(buffer: Buffer): ParsedFile {
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new RagError('DOCX file signature is invalid.', 'parse_error');
  const xmlBuf = readZipEntry(buffer, 'word/document.xml');
  if (!xmlBuf) throw new RagError('DOCX does not contain word/document.xml.', 'parse_error');
  const xml = xmlBuf.toString('utf8');
  const body = xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, (table) => {
    const rows = [...table.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map((row) =>
      [...row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].map((cell) =>
        [...cell[0].matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map((p) => paragraphToText(p[0]).text).join(' ').trim()).join(' | '));
    return '<w:p><w:t>' + rows.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</w:t></w:p>';
  });
  const out: string[] = [];
  let title: string | undefined;
  for (const m of body.matchAll(/<w:p\b[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g)) {
    const { text, level } = paragraphToText(m[0]);
    if (!text) continue;
    if (level) { out.push('#'.repeat(level) + ' ' + text.replace(/\s+/g, ' ')); title ??= text; }
    else out.push(text);
  }
  const text = out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new RagError('DOCX contains no extractable text.', 'parse_error');
  return { text, format: 'docx', title };
}

// ---------------- HTML / JSON / CSV ----------------

export function htmlToText(html: string): { text: string; title?: string | undefined } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code: string) => '\n\n```\n' + code.replace(/<[^>]+>/g, '') + '\n```\n\n');
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => '\n\n' + '#'.repeat(Number(level)) + ' ' + inner.replace(/<[^>]+>/g, '').trim() + '\n\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n- ').replace(/<\/(p|div|section|article|tr|table|ul|ol|blockquote)>/gi, '\n\n').replace(/<br\s*\/?>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ');
  s = decodeEntities(s.replace(/<[^>]+>/g, ''));
  s = s.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { text: s, title: title ? decodeEntities(title).trim() : undefined };
}

function jsonScalar(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function jsonToText(raw: string): string {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new RagError('JSON file is not valid JSON.', 'parse_error'); }
  const render = (value: unknown, depth: number): string => {
    if (Array.isArray(value)) {
      return value.slice(0, 5000).map((item, index) => (item && typeof item === 'object'
        ? `Item ${index + 1}:\n${render(item, depth + 1)}` : '- ' + jsonScalar(item))).join('\n\n');
    }
    if (value && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).map(([key, v]) => (v && typeof v === 'object' && depth < 4
        ? `${key}:\n${render(v, depth + 1).split('\n').map((line) => '  ' + line).join('\n')}` : `${key}: ${jsonScalar(v)}`)).join('\n');
    }
    return jsonScalar(value);
  };
  return render(data, 0);
}

export function parseCsv(raw: string, maxRows = 20_000): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let field = ''; let quoted = false;
  const text = normalizeNewlines(raw);
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); field = ''; if (row.some((cell) => cell.trim())) rows.push(row); row = []; }
    else field += c;
  }
  if (field || row.length) { row.push(field); if (row.some((cell) => cell.trim())) rows.push(row); }
  return rows;
}

export function csvToText(raw: string): string {
  const rows = parseCsv(raw);
  if (rows.length < 1) throw new RagError('CSV file is empty.', 'parse_error');
  const header = rows[0]!.map((cell) => cell.trim());
  return rows.slice(1).map((row, index) => `Row ${index + 1}: ` + header.map((name, col) => `${name || 'column' + (col + 1)}: ${(row[col] ?? '').trim()}`).join('; ')).join('\n\n') || header.join(', ');
}

// ---------------- entry point ----------------

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

export function validateSourceName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > 240 || /[\\/]/.test(trimmed) || [...trimmed].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new RagError('Source name must be a plain filename.', 'invalid_input');
  }
  return trimmed;
}

export async function parseFile(name: string, bytes: Buffer, options: { ocr?: boolean; parser?: DocumentParser } = {}): Promise<ParsedFile> {
  const filename = validateSourceName(name);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_FILE_BYTES) throw new RagError('File must be non-empty and no larger than 15 MB.', 'invalid_input');
  const ext = extensionOf(filename);
  if (!(SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new RagError('Unsupported file type. Supported: PDF, DOCX, MD, TXT, HTML, JSON, CSV.', 'unsupported_type');
  }
  let result: ParsedFile;
  if (ext === '.pdf') {
    const parsed = await (options.parser ?? new DocumentParser()).parse(filename, bytes, { ocr: options.ocr === true });
    result = { text: parsed.text, format: 'pdf', pages: parsed.pages };
  } else if (ext === '.docx') result = extractDocx(bytes);
  else {
    const raw = bytes.toString('utf8');
    if (raw.includes('\u0000')) throw new RagError('File looks binary, not text.', 'parse_error');
    if (ext === '.html' || ext === '.htm') { const h = htmlToText(raw); result = { text: h.text, format: 'html', title: h.title }; }
    else if (ext === '.json') result = { text: jsonToText(raw), format: 'json' };
    else if (ext === '.csv') result = { text: csvToText(raw), format: 'csv' };
    else result = { text: normalizeNewlines(raw).trim(), format: ext === '.md' || ext === '.markdown' ? 'markdown' : 'text' };
  }
  if (!result.text.trim()) throw new RagError('File contains no usable text.', 'parse_error');
  if (result.text.length > MAX_TEXT_CHARS) throw new RagError('Extracted text exceeds the 2 million character limit.', 'invalid_input');
  return result;
}
