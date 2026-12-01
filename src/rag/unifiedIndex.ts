/**
 * Unified index of everything JARVIS knows (approved material only).
 *
 * One job walks a list of IndexSources, embeds and indexes every item into the hybrid store with a
 * per-source `collection`, incrementally (RagService de-duplicates by content hash, so unchanged
 * items cost nothing), and removes indexed items whose origin disappeared, was revoked or was
 * rejected. Each source is responsible for returning ONLY approved items: pending or rejected
 * episodes, un-flagged conversations, etc. are never listed and therefore never indexed. A source
 * that errors is left untouched (no pruning), so a transient failure cannot wipe an index.
 * run() can be called on demand ("reindex all") and startPolling() re-runs it on an interval so
 * revocations propagate.
 */
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { episodeToText } from '../learning/episodeStore.js';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import { CODE_EXTENSIONS, FOLDER_EXTENSIONS, isInsideApproved, listFolderFiles } from './connectors/folders.js';
import { readLegacyDocuments, stitchChunks } from './migrate.js';
import { jsonToText, parseFile } from './parsers.js';
import type { EpisodeSource, RagService } from './service.js';
import type { SourceType } from './types.js';

export interface IndexItem {
  key: string;
  title: string;
  text: string;
  type: SourceType;
  /** Overrides the source's default collection. */
  collection?: string | undefined;
  project?: string | undefined;
  path?: string | undefined;
  date?: number | undefined;
  author?: string | undefined;
  sourceName?: string | undefined;
  /** Items are approved by their own store; false leaves a NEW collection pending. */
  autoApprove?: boolean | undefined;
  documentId?: string | undefined;
  originKey?: string | undefined;
  aclOwner?: string | undefined;
}

export interface IndexSource {
  id: string;
  label: string;
  collection: string;
  /** Origin-key prefix used to find (and prune) this source's documents. */
  originPrefix?: string | undefined;
  list(): Promise<IndexItem[]> | IndexItem[];
}

export interface SourceProgress {
  source: string;
  label: string;
  collection: string;
  state: 'idle' | 'running' | 'done' | 'error';
  total: number;
  done: number;
  added: number; updated: number; unchanged: number; removed: number; failed: number;
  error?: string | undefined;
  finishedAt?: number | undefined;
}

export interface IndexProgress { running: boolean; startedAt?: number | undefined; finishedAt?: number | undefined; sources: SourceProgress[] }

const safeName = (value: string, fallback: string): string => (value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, 120) || fallback);
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'x';

export class UnifiedIndexer {
  private state: IndexProgress;
  private current: Promise<IndexProgress> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly service: RagService, private readonly sources: IndexSource[], private readonly options: { aclOwner?: string } = {}) {
    this.state = { running: false, sources: sources.map((s) => this.blank(s)) };
  }

  private blank(s: IndexSource): SourceProgress {
    return { source: s.id, label: s.label, collection: s.collection, state: 'idle', total: 0, done: 0, added: 0, updated: 0, unchanged: 0, removed: 0, failed: 0 };
  }

  progress(): IndexProgress { return structuredClone(this.state); }

  run(only?: string[]): Promise<IndexProgress> {
    if (this.current) return this.current;
    this.current = this.execute(only).finally(() => { this.current = undefined; });
    return this.current;
  }

  private async execute(only?: string[]): Promise<IndexProgress> {
    this.state.running = true; this.state.startedAt = Date.now();
    for (const source of this.sources) {
      if (only && !only.includes(source.id)) continue;
      const progress = this.state.sources.find((p) => p.source === source.id)!;
      Object.assign(progress, this.blank(source), { state: 'running' as const });
      try {
        await this.indexSource(source, progress);
        progress.state = 'done';
      } catch (error) {
        progress.state = 'error';
        progress.error = (error instanceof Error ? error.message : 'failed').slice(0, 200);
      }
      progress.finishedAt = Date.now();
    }
    this.state.running = false; this.state.finishedAt = Date.now();
    return this.progress();
  }

  private async indexSource(source: IndexSource, progress: SourceProgress): Promise<void> {
    const prefix = source.originPrefix ?? `u:${source.id}:`;
    const items = await source.list();
    progress.total = items.length;
    const live = new Set<string>();
    for (const item of items) {
      const originKey = item.originKey ?? prefix + item.key;
      live.add(originKey);
      try {
        const collection = item.collection ?? source.collection;
        const result = await this.service.ingestText({
          sourceName: item.sourceName ?? safeName(`${source.id}-${item.key}`, source.id), title: item.title, content: item.text, collection, type: item.type,
          project: item.project, path: item.path, date: item.date, author: item.author, originKey, documentId: item.documentId,
          ...(item.autoApprove === false ? {} : { autoApprove: { by: 'unified-index' } }), ...(item.aclOwner ?? this.options.aclOwner ? { aclOwner: item.aclOwner ?? this.options.aclOwner } : {}),
        });
        if (result.duplicate) progress.unchanged++; else if (result.replaced) progress.updated++; else progress.added++;
      } catch { progress.failed++; }
      progress.done++;
    }
    // Prune what is no longer approved / present (only reached when listing succeeded).
    for (const doc of this.service.control.documents()) {
      if (doc.originKey?.startsWith(prefix) && !live.has(doc.originKey)) { await this.service.deleteDocument(doc.id); progress.removed++; }
    }
  }

  startPolling(intervalMs: number, firstRunDelayMs = 15_000): void {
    this.stop();
    const tick = () => { void this.run().catch(() => undefined); };
    const first = setTimeout(tick, firstRunDelayMs); first.unref?.();
    this.timer = setInterval(tick, Math.max(30_000, intervalMs)); this.timer.unref?.();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}

// ---------------------------------------------------------------------------
// Source builders
// ---------------------------------------------------------------------------

/** Approved VS Code / JARVIS Learn episodes only. */
export function episodesSource(store: EpisodeSource): IndexSource {
  return {
    id: 'episodes', label: 'Approved episodes', collection: 'episodes', originPrefix: 'episode:',
    list: () => store.list('approved').map((s) => ({
      key: s.id, originKey: 'episode:' + s.id, title: (s.episode.prompt ?? 'Episode').slice(0, 80), text: episodeToText(s), type: 'episode' as const,
      project: s.episode.workspace?.slice(0, 80), date: Date.parse(s.episode.startedAt) || undefined, sourceName: `episode-${s.id.slice(0, 40)}`,
    })),
  };
}

/** Long-term personal memory (records only exist after the owner/learning approval flow). */
export function memorySource(memory: { active(): Array<{ id: string; category: string; content: string; updatedAt: number }> }): IndexSource {
  return {
    id: 'memory', label: 'Approved memory', collection: 'memory',
    list: () => memory.active().map((m) => ({ key: m.id, title: `Memory (${m.category})`, text: m.content, type: 'text' as const, date: m.updatedAt, project: m.category })),
  };
}

/** Studio conversations the owner marked "use for training / knowledge". */
export function studioChatsSource(store: { all(): Array<{ id: string; title: string; useForTraining: boolean; updatedAt: number; messages: Array<{ role: string; content: string }> }> }): IndexSource {
  return {
    id: 'studio-chats', label: 'Studio chats marked for knowledge', collection: 'studio-chats',
    list: () => store.all().filter((c) => c.useForTraining && c.messages.length).map((c) => ({
      key: c.id, title: c.title || 'Conversation', type: 'conversation' as const, date: c.updatedAt,
      text: c.messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n'),
    })),
  };
}

/** Approved browser pages and traces, when a browser store exists. */
export function browserSource(store: { listApproved(): Array<{ id: string; title?: string; url?: string; text: string; capturedAt?: number }> }): IndexSource {
  return {
    id: 'browser', label: 'Approved browser pages', collection: 'browser',
    list: () => store.listApproved().map((p) => ({ key: p.id, title: p.title ?? p.url ?? 'Page', text: p.text, type: 'text' as const, path: p.url, date: p.capturedAt })),
  };
}

/** The existing document RAG library (read-only), honouring the knowledge-source registry. */
export function legacyDocumentsSource(options: { path: string; ownerControlToken: string; registry?: KnowledgeSourceRegistry | undefined }): IndexSource {
  return {
    id: 'documents', label: 'Documents (existing library)', collection: 'legacy', originPrefix: 'legacy:',
    list: () => readLegacyDocuments(options.path, options.ownerControlToken)
      .filter((d) => !/^episode-/.test(d.sourceName))
      .map((d) => ({
        key: d.id, originKey: 'legacy:' + d.id, documentId: 'legacy-' + d.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60), title: d.title, sourceName: d.sourceName,
        text: stitchChunks(d.chunks.map((c) => c.text)), type: 'legacy' as const, collection: d.collection ?? 'legacy', date: d.createdAt, aclOwner: d.ownerDeviceId,
        autoApprove: Boolean(options.registry?.isApproved(d.collection)),
      })),
  };
}

const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SECRET_ASSIGN = /((?:password|passwd|secret|api[_-]?key|access[_-]?key|token)\w*\s*[:=]\s*)(['"])[^'"\n]{8,}\2/gi;

/** Code and docs under owner-approved workspace roots; respects .gitignore and the secret-file denylist. */
export function repositorySource(roots: () => Array<{ name: string; path: string }>): IndexSource {
  return {
    id: 'repositories', label: 'Approved code repositories', collection: 'code',
    list: async () => {
      const items: IndexItem[] = [];
      const approved = roots().map((r) => r.path);
      for (const root of roots()) {
        let listing;
        try { listing = listFolderFiles(root.path, { extensions: new Set([...CODE_EXTENSIONS, ...FOLDER_EXTENSIONS]), gitignore: true }); } catch { continue; }
        for (const file of listing.files) {
          if (!isInsideApproved(file.absolute, approved)) continue;
          const ext = extname(file.absolute).toLowerCase();
          let text: string;
          try {
            if (CODE_EXTENSIONS.has(ext)) {
              const raw = readFileSync(file.absolute, 'utf8');
              if (KEY_BLOCK.test(raw) || raw.includes('\u0000')) continue;
              text = `File: ${file.relative}\n\n\`\`\`${ext.slice(1)}\n${raw.replace(SECRET_ASSIGN, '$1$2[REDACTED]$2')}\n\`\`\``;
            } else {
              const parsed = await parseFile(basename(file.absolute), readFileSync(file.absolute));
              if (KEY_BLOCK.test(parsed.text)) continue;
              text = parsed.text.replace(SECRET_ASSIGN, '$1$2[REDACTED]$2');
            }
          } catch { continue; }
          items.push({ key: `${root.name}/${file.relative}`, title: file.relative, text, type: 'project-doc', collection: 'code-' + slug(root.name), project: root.name, path: file.relative, date: Math.round(file.mtimeMs), sourceName: basename(file.absolute) });
        }
      }
      return items;
    },
  };
}

/** The organization (ecosystem) registry JSON: one item per project plus the overview. */
export function orgRegistrySource(filePath: string): IndexSource {
  return {
    id: 'org-registry', label: 'Organization registry', collection: 'org-registry',
    list: () => {
      let data: { projects?: Array<Record<string, unknown>> } & Record<string, unknown>;
      try { data = JSON.parse(readFileSync(filePath, 'utf8')); } catch { return []; }
      const items: IndexItem[] = [];
      const { projects, ...overview } = data;
      items.push({ key: 'overview', title: 'Organization registry overview', text: jsonToText(JSON.stringify(overview)), type: 'text' });
      for (const project of projects ?? []) {
        const code = String(project.code ?? project.name ?? '');
        if (code) items.push({ key: code, title: 'Project ' + code, text: `Project ${code}\n` + jsonToText(JSON.stringify(project)), type: 'text', project: code });
      }
      return items;
    },
  };
}
