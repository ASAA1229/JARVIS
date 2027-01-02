/**
 * Approval history keeps a short title of each decided item, a batch keeps undo data, and a learning event keeps the text
 * it was learned from. All can hold the text of a memory the owner deletes later, so a deletion clears them too (MEM-07).
 * The decision itself stays.
 */
import type { StorageRepository } from './repository.js';

export const DELETED_TEXT = '[deleted]';
const TITLE_CHARS = 120; // approval titles are the text clipped to 120 characters plus '...' (approvals/queues.ts)

export function scrubDeletedText(repo: StorageRepository, target: { itemIds?: Iterable<string>; text?: string | undefined }): number {
  const ids = new Set(target.itemIds ?? []);
  const text = target.text?.trim();
  const titles = text ? new Set([text, text.slice(0, 200), text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS)}...` : text]) : new Set<string>();
  let scrubbed = 0;
  repo.transaction(() => {
    for (const approval of repo.approvals.list()) {
      if (!approval.summary || approval.summary === DELETED_TEXT) continue;
      if (!ids.has(approval.itemId) && !titles.has(approval.summary)) continue;
      ids.add(approval.itemId); // the same item may also have undo data in its batch
      repo.approvals.put({ ...approval, summary: DELETED_TEXT });
      scrubbed += 1;
    }
    for (const batch of repo.batches.list()) {
      let changed = false;
      for (const item of batch.items) {
        const content = (item.undo as { content?: unknown } | undefined)?.content;
        if (item.undo === undefined || (!ids.has(item.id) && !(text && content === text))) continue;
        delete item.undo;
        changed = true;
        scrubbed += 1;
      }
      if (changed) repo.batches.put(batch);
    }
    if (text) {
      for (const event of repo.learningEvents.list()) {
        if (event.text.trim() === text && repo.learningEvents.delete(event.id)) scrubbed += 1;
      }
    }
  });
  return scrubbed;
}
