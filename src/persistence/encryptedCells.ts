import { createHash } from 'node:crypto';

/** Encrypted columns of the SQL mirrors, shared by the PostgreSQL and MySQL stores (key rotation, purge archive). */
export interface EncryptedCell { scope: string; id: string; aad: string; value: string }

export type RelationalKind = 'studio_conversations' | 'episodes' | 'approvals';

/** Table that holds each mirrored kind. */
export const RELATIONAL_TABLES: Readonly<Record<RelationalKind, string>> = { studio_conversations: 'studio_conversations', episodes: 'ide_captures', approvals: 'approvals' };

/** Rows that are compared by content, because they carry no change time of their own. */
export type ComparedKind = Extract<RelationalKind, 'episodes' | 'approvals'>;

/** Fingerprint of everything an upload can change in such a row. An absent and an empty value are stored the same way. */
export function rowVersion(status: string, batchId: string | null | undefined, text: string | null | undefined): string {
  return createHash('sha256').update(JSON.stringify([status, batchId || null, text || null])).digest('base64');
}

export const ENCRYPTED_COLUMNS: ReadonlyArray<{ table: string; column: string; label: string }> = [
  { table: 'studio_conversations', column: 'title_enc', label: 'conv.title' },
  { table: 'studio_messages', column: 'content_enc', label: 'msg.content' },
  { table: 'approvals', column: 'summary_enc', label: 'appr.summary' },
  { table: 'ide_captures', column: 'prompt_enc', label: 'cap.prompt' },
];

export function encryptedColumn(table: string): { table: string; column: string; label: string } {
  const spec = ENCRYPTED_COLUMNS.find((x) => x.table === table);
  if (!spec) throw new Error('Unknown encrypted table.');
  return spec;
}
