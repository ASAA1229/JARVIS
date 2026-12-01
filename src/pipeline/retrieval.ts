/**
 * Context retrieval for the reasoning pipeline. Long-term evidence only: approved memory layers (never the
 * short-term window), approved episodes, a knowledge-graph snippet and RAG chunks with citations. Short-term
 * conversation context is handled separately (see ChatPipeline) so it can never be mistaken for a stored fact.
 */
import type { RankedChunk } from '../rag/types.js';
import type { MemoryLayerName } from '../storage/repository.js';
import type { ContextItem } from './types.js';

export interface LayersLike {
  recall(query: string, options?: { layers?: readonly MemoryLayerName[]; project?: string | undefined; limit?: number }): Array<{ id: string; layer: MemoryLayerName; content: string; project?: string | undefined }>;
  remember(layer: MemoryLayerName, input: { content: string; conversationId?: string | undefined; source?: string | undefined; project?: string | undefined }): unknown;
  summarizeShortTerm(conversationId: string, maxChars?: number): string;
}

export interface RetrievalDeps {
  layers?: LayersLike | undefined;
  /** Used only when no layered memory is wired (older personal-memory path). Must return approved items only. */
  legacyMemory?: ((deviceId: string, query: string) => Promise<Array<{ label: string; content: string }>>) | undefined;
  episodes?: ((query: string, limit: number) => Array<{ id: string; text: string; status?: string }>) | undefined;
  documents?: ((deviceId: string, query: string, limit: number) => Promise<Array<{ content: string; source: { sourceName: string; chunk: number } }>>) | undefined;
  graph?: ((query: string) => Array<{ label: string; content: string }>) | undefined;
  rag?: { retrieve(query: string, options?: { k?: number }): Promise<RankedChunk[]> } | undefined;
}

export const DURABLE: readonly MemoryLayerName[] = ['long_term', 'preference', 'project', 'organizational'];

export async function retrieveContext(deps: RetrievalDeps, query: string, options: { deviceId?: string | undefined; project?: string | undefined; signal?: AbortSignal }): Promise<{ items: ContextItem[]; notes: string[] }> {
  const items: ContextItem[] = [];
  const notes: string[] = [];
  const attempt = async (name: string, run: () => void | Promise<void>) => {
    try { await run(); } catch { notes.push(`${name} retrieval failed`); } // context is best effort; it must not block the chat
  };
  await attempt('memory', async () => {
    if (deps.layers) {
      for (const hit of deps.layers.recall(query, { layers: DURABLE, project: options.project, limit: 6 })) {
        items.push({ label: `memory:${hit.layer}`, content: hit.content, kind: 'memory', status: 'approved' });
      }
    } else if (deps.legacyMemory && options.deviceId) {
      for (const hit of await deps.legacyMemory(options.deviceId, query)) items.push({ label: hit.label, content: hit.content, kind: 'memory' });
    }
  });
  await attempt('episode', () => {
    for (const match of deps.episodes?.(query, 3) ?? []) items.push({ label: `episode:${match.id}`, content: match.text, kind: 'episode', status: match.status ?? 'approved' });
  });
  await attempt('document', async () => {
    if (!deps.documents || !options.deviceId) return;
    for (const match of (await deps.documents(options.deviceId, query, 3)).slice(0, 3)) {
      items.push({ label: `document:${match.source.sourceName}#chunk-${match.source.chunk}`, content: match.content, kind: 'document' });
    }
  });
  await attempt('graph', () => {
    for (const item of deps.graph?.(query) ?? []) items.push({ label: item.label, content: item.content, kind: 'graph' });
  });
  await attempt('rag', async () => {
    if (!deps.rag) return;
    for (const chunk of await deps.rag.retrieve(query, { k: 4 })) {
      const c = chunk.citation;
      items.push({ label: `rag:${c.source}#${c.chunk}`, content: chunk.content, kind: 'rag', citation: c.n, status: 'approved' });
    }
  });
  return { items, notes };
}
