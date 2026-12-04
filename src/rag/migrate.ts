/**
 * One-time, idempotent import of the legacy DocumentRagStore into the new RAG store.
 *
 * The legacy store is only READ (its encrypted file is opened with the same owner-token crypto);
 * it is never modified or deleted, so the old routes keep working. Chunks were stored with a
 * 180-character overlap, so each document is stitched back together by removing that overlap and
 * is then re-chunked, embedded and indexed with the new pipeline. Imported documents get the stable
 * id "legacy-<oldId>", which makes re-runs skip what is already there; a completion marker in the
 * control state makes the whole run a no-op afterwards.
 *
 * Approval: imported collections arrive PENDING (the owner must approve them) unless the legacy
 * knowledge-source registry already approved that collection. Episode copies ("episode-*") are
 * skipped because RagService.syncEpisodes rebuilds them from the episode store.
 */
import { EncryptedJsonFile } from '../memory/encryptedJsonFile.js';
import type { KnowledgeSourceRegistry } from '../memory/knowledgeSources.js';
import type { RagService } from './service.js';

interface LegacyDocument {
  id: string; ownerDeviceId: string; title: string; sourceName: string; collection?: string; createdAt: number; updatedAt: number;
  chunks: Array<{ text: string }>;
}

export const LEGACY_MIGRATION_NAME = 'document-rag-v1';

export function stitchChunks(chunks: string[]): string {
  let out = '';
  for (const chunk of chunks) {
    if (!out) { out = chunk; continue; }
    const max = Math.min(300, out.length, chunk.length);
    let overlap = 0;
    for (let n = max; n >= 20; n--) { if (out.endsWith(chunk.slice(0, n))) { overlap = n; break; } }
    out += overlap ? chunk.slice(overlap) : '\n' + chunk;
  }
  return out;
}

export function readLegacyDocuments(filePath: string, ownerControlToken: string): LegacyDocument[] {
  const file = new EncryptedJsonFile<{ version: 1; documents: LegacyDocument[] }>(filePath, ownerControlToken, 'JARVIS-DOCUMENT-RAG-V1');
  const payload = file.read();
  if (payload === undefined) return [];
  if (!payload || payload.version !== 1 || !Array.isArray(payload.documents)) throw new Error('Legacy document library failed validation; migration aborted.');
  return payload.documents;
}

export interface MigrationResult { alreadyDone: boolean; imported: number; skipped: number; failed: number }

export async function migrateDocumentRagStore(
  service: RagService,
  options: { legacyPath: string; ownerControlToken: string; registry?: KnowledgeSourceRegistry | undefined; force?: boolean },
): Promise<MigrationResult> {
  const done = service.control.migration(LEGACY_MIGRATION_NAME);
  if (done && !options.force) return { alreadyDone: true, imported: done.imported, skipped: done.skipped, failed: 0 };
  const docs = readLegacyDocuments(options.legacyPath, options.ownerControlToken);
  let imported = 0; let skipped = 0; let failed = 0;
  for (const doc of docs) {
    const documentId = 'legacy-' + doc.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    if (service.control.getDocument(documentId) || /^episode-/.test(doc.sourceName)) { skipped++; continue; }
    const collection = doc.collection ?? 'legacy';
    try {
      service.control.ensureCollection(collection, 'pending');
      if (options.registry?.isApproved(doc.collection)) service.control.approveCollection(collection, 'legacy-knowledge-source');
      await service.ingestText({
        sourceName: doc.sourceName, title: doc.title, content: stitchChunks(doc.chunks.map((c) => c.text)), collection, type: 'legacy',
        date: doc.createdAt, aclOwner: doc.ownerDeviceId, documentId, originKey: 'legacy:' + doc.id,
      });
      imported++;
    } catch { failed++; }
  }
  if (failed === 0) service.control.recordMigration(LEGACY_MIGRATION_NAME, imported + (done?.imported ?? 0), skipped);
  return { alreadyDone: false, imported, skipped, failed };
}
