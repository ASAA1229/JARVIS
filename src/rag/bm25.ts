import { tokenize } from './text.js';

export interface Bm25Hit { index: number; score: number }

/** Okapi BM25 over an in-memory candidate set (k1 = 1.4, b = 0.75). */
export function bm25Rank(query: string, documents: string[], k1 = 1.4, b = 0.75): Bm25Hit[] {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !documents.length) return [];
  const tokenized = documents.map((doc) => tokenize(doc));
  const avgLen = tokenized.reduce((sum, t) => sum + t.length, 0) / documents.length || 1;
  const df = new Map<string, number>();
  const tfs = tokenized.map((tokens) => {
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const term of terms) if (tf.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
    return tf;
  });
  const n = documents.length;
  const hits: Bm25Hit[] = [];
  tfs.forEach((tf, index) => {
    const len = tokenized[index]!.length || 1;
    let score = 0;
    for (const term of terms) {
      const f = tf.get(term);
      if (!f) continue;
      const d = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - d + 0.5) / (d + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (len / avgLen))));
    }
    if (score > 0) hits.push({ index, score });
  });
  return hits.sort((x, y) => y.score - x.score);
}
