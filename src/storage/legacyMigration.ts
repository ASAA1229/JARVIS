/**
 * Opt-in, idempotent migration from the existing encrypted JSON stores into the structured repository.
 *
 * The JSON stores keep working unchanged and stay authoritative for chat retrieval; this only COPIES approved
 * data into the memory layers so it can be recalled, counted and cascaded uniformly. Running it twice does not
 * duplicate anything (deterministic ids, existing rows including tombstones are never overwritten).
 */
import { randomBytes } from 'node:crypto';
import type { EpisodeStore } from '../learning/episodeStore.js';
import type { MemoryLayers } from '../memory/layers/memoryLayers.js';
import type { PersonalMemoryStore } from '../memory/personalMemoryStore.js';
import type { StorageRepository } from './repository.js';

export interface LegacyMigrationResult {
  memory: { imported: number; skipped: number };
  episodes: { imported: number; skipped: number };
}

export function migrateLegacyStores(options: {
  repo: StorageRepository;
  personalMemory?: PersonalMemoryStore | undefined;
  episodes?: EpisodeStore | undefined;
  layers?: MemoryLayers | undefined;
  now?: () => number;
}): LegacyMigrationResult {
  const now = (options.now ?? Date.now)();
  const result: LegacyMigrationResult = { memory: { imported: 0, skipped: 0 }, episodes: { imported: 0, skipped: 0 } };
  options.repo.transaction(() => {
    for (const record of options.personalMemory?.active() ?? []) {
      const id = `legacy-pm-${record.id}`;
      if (options.repo.memoryItems.get(id)) { result.memory.skipped += 1; continue; }
      options.repo.memoryItems.put({
        id, layer: record.category === 'preference' ? 'preference' : 'long_term', content: record.content, source: 'legacy:personal-memory',
        status: 'approved', createdAt: record.createdAt, updatedAt: now, decidedAt: record.source?.approvedAt ?? record.createdAt,
        expiresAt: record.expiresAt, meta: { personalMemoryId: record.id, mirrorOwned: true, migrated: true },
      });
      result.memory.imported += 1;
    }
    if (options.episodes && options.layers) {
      const approved = options.episodes.list('approved');
      result.episodes.imported = options.layers.syncEpisodes(approved);
      result.episodes.skipped = approved.length - result.episodes.imported;
    }
    options.repo.metrics.put({
      id: randomBytes(8).toString('hex'), name: 'storage.legacy_migration', value: result.memory.imported + result.episodes.imported,
      tags: { memory: String(result.memory.imported), episodes: String(result.episodes.imported) }, createdAt: now,
    });
  });
  return result;
}
