import { createHash } from 'node:crypto';

export const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

import { countTokens } from './tokenizer.js';

/** Token estimate used for context budgets (see tokenizer.ts). */
export const estimateTokens = (text: string, model?: string): number => countTokens(text, model);

const STOPWORDS = new Set(('a an and are as at be been but by can did do does for from had has have how i if in into is it its of on or our so such that the their then there these this to was were what when where which who why will with you your not no').split(' '));

/** Light plural/gerund stemmer: enough to make "limits"/"limit" and "storing"/"stored" meet. */
export function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w;
}

export function tokenize(text: string, options: { stopwords?: boolean } = {}): string[] {
  const keepStop = options.stopwords === false;
  const raw = text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/);
  const out: string[] = [];
  for (const token of raw) {
    if (!token || token.length > 40) continue;
    if (!keepStop && STOPWORDS.has(token)) continue;
    out.push(stem(token));
  }
  return out;
}

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
}
