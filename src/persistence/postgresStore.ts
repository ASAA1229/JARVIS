/**
 * PostgreSQL: structured records. Sensitive text columns are encrypted with an
 * owner-token-derived key; state_files contains JARVIS's already-protected state.
 */
import pg, { type Pool as PgPool } from 'pg';
import { createHash } from 'node:crypto';
import { ColumnCipher } from '../storage/columnCipher.js';
import { ENCRYPTED_COLUMNS, RELATIONAL_TABLES, encryptedColumn, rowVersion, type ComparedKind, type EncryptedCell, type RelationalKind } from './encryptedCells.js';
import type { StudioConversation } from '../studio/studioStore.js';

const { Client, Pool } = pg;
const DATABASE_NAME = /^[A-Za-z0-9_]{1,48}$/;

export const POSTGRES_MIGRATIONS: Array<{ version: number; statements: string[] }> = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS state_files (
        name VARCHAR(255) PRIMARY KEY, content BYTEA NOT NULL, sha256 CHAR(64) NOT NULL,
        size_bytes BIGINT NOT NULL, mtime_ms BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS studio_conversations (
        id UUID PRIMARY KEY, title_enc TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        use_for_training BOOLEAN NOT NULL DEFAULT FALSE, message_count INTEGER NOT NULL DEFAULT 0)`,
      `CREATE INDEX IF NOT EXISTS idx_conv_updated ON studio_conversations(updated_at)`,
      `CREATE TABLE IF NOT EXISTS studio_messages (
        id UUID PRIMARY KEY, conversation_id UUID NOT NULL, role VARCHAR(16) NOT NULL,
        content_enc TEXT NOT NULL, created_at BIGINT NOT NULL, model VARCHAR(128), rating VARCHAR(8))`,
      `CREATE INDEX IF NOT EXISTS idx_msg_conv ON studio_messages(conversation_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS approvals (
        id VARCHAR(128) PRIMARY KEY, queue VARCHAR(64) NOT NULL, item_id VARCHAR(128) NOT NULL, status VARCHAR(16) NOT NULL,
        batch_id VARCHAR(128), summary_enc TEXT, created_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_appr_status ON approvals(queue, status)`,
      `CREATE TABLE IF NOT EXISTS ide_captures (
        id VARCHAR(128) PRIMARY KEY, status VARCHAR(16) NOT NULL, source VARCHAR(64), key_id VARCHAR(64),
        received_at VARCHAR(40) NOT NULL, prompt_enc TEXT)`,
      `CREATE INDEX IF NOT EXISTS idx_cap_status ON ide_captures(status)`,
    ],
  },
];

export interface PgConversationRow { id: string; title: string; createdAt: number; updatedAt: number; useForTraining: boolean; messageCount: number }
export interface PgApprovalRow { id: string; queue: string; itemId: string; status: string; batchId?: string | undefined; summary?: string | undefined; createdAt: number }
export interface PgCaptureRow { id: string; status: string; source?: string | undefined; keyId?: string | undefined; receivedAt: string; prompt?: string | undefined }

export const POSTGRES_CIPHER_PURPOSE = 'JARVIS-DB-POSTGRES-V1';
export const PROVISION_CONNECT_TIMEOUT_MS = 10_000;
export const PROVISION_QUERY_TIMEOUT_MS = 30_000;

export class PostgresStore {
  private pool?: PgPool;
  private readonly cipher: ColumnCipher;
  readonly database: string;

  constructor(private readonly url: string, ownerControlToken: string) {
    this.cipher = new ColumnCipher(ownerControlToken, POSTGRES_CIPHER_PURPOSE);
    this.database = decodeURIComponent(new URL(url).pathname.slice(1));
    if (!DATABASE_NAME.test(this.database)) throw new Error('PostgreSQL database name is invalid');
  }

  /** Creates the configured database when missing, then applies pending migrations. */
  async connect(): Promise<void> {
    const target = new URL(this.url);
    const adminUrl = new URL(target);
    adminUrl.pathname = '/postgres';
    // One-time provisioning: CREATE DATABASE copies a template and can take several seconds on a busy host, so the
    // admin connection gets a longer budget than the runtime pool (whose short timeouts keep the mirror responsive).
    const admin = new Client({ connectionString: adminUrl.href, connectionTimeoutMillis: PROVISION_CONNECT_TIMEOUT_MS, query_timeout: PROVISION_QUERY_TIMEOUT_MS });
    await admin.connect();
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [this.database]);
      if (exists.rowCount === 0 && this.database !== 'postgres') {
        try {
          await admin.query(`CREATE DATABASE "${this.database}"`);
        } catch (error) {
          if ((error as { code?: string }).code !== '42P04') throw error;
        }
      }
    } finally {
      await admin.end();
    }

    this.pool = new Pool({ connectionString: this.url, max: 4, connectionTimeoutMillis: 4000, query_timeout: 5000, application_name: 'jarvis' });
    await this.p().query('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at BIGINT NOT NULL)');
    const rows = await this.p().query<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.rows.map((row) => Number(row.version)));
    for (const migration of POSTGRES_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      const client = await this.p().connect();
      try {
        await client.query('BEGIN');
        for (const statement of migration.statements) await client.query(statement);
        await client.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING', [migration.version, Date.now()]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  }

  private p(): PgPool { if (!this.pool) throw new Error('PostgreSQL store is not connected'); return this.pool; }
  async close(): Promise<void> { const pool = this.pool; this.pool = undefined; await pool?.end(); }
  async ping(): Promise<void> { await this.p().query('SELECT 1'); }
  async schemaVersion(): Promise<number> {
    const result = await this.p().query<{ v: string | null }>('SELECT MAX(version) AS v FROM schema_migrations');
    return Number(result.rows[0]?.v ?? 0);
  }

  async fileHashes(): Promise<Map<string, string>> {
    const result = await this.p().query<{ name: string; sha256: string }>('SELECT name, sha256 FROM state_files');
    return new Map(result.rows.map((row) => [row.name, row.sha256]));
  }
  async putFile(name: string, content: Buffer, mtimeMs: number): Promise<string> {
    const sha = createHash('sha256').update(content).digest('hex');
    await this.p().query(
      `INSERT INTO state_files (name, content, sha256, size_bytes, mtime_ms, updated_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (name) DO UPDATE SET content=EXCLUDED.content, sha256=EXCLUDED.sha256, size_bytes=EXCLUDED.size_bytes, mtime_ms=EXCLUDED.mtime_ms, updated_at=EXCLUDED.updated_at`,
      [name, content, sha, content.length, Math.round(mtimeMs), Date.now()],
    );
    return sha;
  }
  async listFiles(): Promise<string[]> {
    const result = await this.p().query<{ name: string }>('SELECT name FROM state_files ORDER BY name');
    return result.rows.map((row) => row.name);
  }
  async getFile(name: string): Promise<Buffer | undefined> {
    const result = await this.p().query<{ content: Buffer }>('SELECT content FROM state_files WHERE name = $1', [name]);
    return result.rows[0] ? Buffer.from(result.rows[0].content) : undefined;
  }

  async upsertConversation(conversation: StudioConversation): Promise<void> {
    await this.p().query(
      `INSERT INTO studio_conversations (id, title_enc, created_at, updated_at, use_for_training, message_count) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET title_enc=EXCLUDED.title_enc, updated_at=EXCLUDED.updated_at, use_for_training=EXCLUDED.use_for_training, message_count=EXCLUDED.message_count`,
      [conversation.id, this.cipher.encrypt(conversation.title, `conv.title.${conversation.id}`), conversation.createdAt, conversation.updatedAt, conversation.useForTraining, conversation.messages.length],
    );
    for (const message of conversation.messages) {
      await this.p().query(
        `INSERT INTO studio_messages (id, conversation_id, role, content_enc, created_at, model, rating) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET content_enc=EXCLUDED.content_enc, rating=EXCLUDED.rating`,
        [message.id, conversation.id, message.role, this.cipher.encrypt(message.content, `msg.content.${message.id}`), message.createdAt, message.model ?? null, message.rating ?? null],
      );
    }
  }
  async conversationStamps(): Promise<Map<string, string>> {
    const result = await this.p().query<{ id: string; updated_at: string; message_count: number }>('SELECT id, updated_at, message_count FROM studio_conversations');
    return new Map(result.rows.map((row) => [row.id, `${Number(row.updated_at)}:${Number(row.message_count)}`]));
  }
  async listConversations(): Promise<PgConversationRow[]> {
    const result = await this.p().query<Record<string, unknown>>('SELECT * FROM studio_conversations ORDER BY updated_at DESC');
    return result.rows.map((row) => ({
      id: String(row.id), title: this.cipher.decrypt(String(row.title_enc), `conv.title.${String(row.id)}`),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), useForTraining: Boolean(row.use_for_training), messageCount: Number(row.message_count),
    }));
  }
  async listMessages(conversationId: string): Promise<Array<{ id: string; role: string; content: string; createdAt: number }>> {
    const result = await this.p().query<Record<string, unknown>>('SELECT id, role, content_enc, created_at FROM studio_messages WHERE conversation_id = $1 ORDER BY created_at', [conversationId]);
    return result.rows.map((row) => ({
      id: String(row.id), role: String(row.role), content: this.cipher.decrypt(String(row.content_enc), `msg.content.${String(row.id)}`), createdAt: Number(row.created_at),
    }));
  }

  async upsertApproval(approval: PgApprovalRow): Promise<void> {
    await this.p().query(
      `INSERT INTO approvals (id, queue, item_id, status, batch_id, summary_enc, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, batch_id=EXCLUDED.batch_id, summary_enc=EXCLUDED.summary_enc`,
      [approval.id, approval.queue, approval.itemId, approval.status, approval.batchId ?? null, approval.summary ? this.cipher.encrypt(approval.summary, `appr.summary.${approval.id}`) : null, approval.createdAt],
    );
  }
  async countApprovals(): Promise<number> {
    const result = await this.p().query<{ n: string }>('SELECT COUNT(*) AS n FROM approvals');
    return Number(result.rows[0]?.n ?? 0);
  }
  async upsertCapture(capture: PgCaptureRow): Promise<void> {
    await this.p().query(
      `INSERT INTO ide_captures (id, status, source, key_id, received_at, prompt_enc) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, prompt_enc=EXCLUDED.prompt_enc`,
      [capture.id, capture.status, capture.source ?? null, capture.keyId ?? null, capture.receivedAt, capture.prompt ? this.cipher.encrypt(capture.prompt, `cap.prompt.${capture.id}`) : null],
    );
  }
  async listCaptures(): Promise<PgCaptureRow[]> {
    const result = await this.p().query<Record<string, unknown>>('SELECT * FROM ide_captures ORDER BY received_at DESC');
    return result.rows.map((row) => ({
      id: String(row.id), status: String(row.status), source: row.source ? String(row.source) : undefined,
      keyId: row.key_id ? String(row.key_id) : undefined, receivedAt: String(row.received_at),
      prompt: row.prompt_enc ? this.cipher.decrypt(String(row.prompt_enc), `cap.prompt.${String(row.id)}`) : undefined,
    }));
  }

  /** id -> version of the stored row, to skip rows that have not changed. A row that cannot be opened is left out. */
  async rowVersions(kind: ComparedKind): Promise<Map<string, string>> {
    const { table, column, label } = encryptedColumn(RELATIONAL_TABLES[kind]);
    const versions = new Map<string, string>();
    for (let after = ''; ;) {
      const { rows } = await this.p().query<{ id: string; status: string; batch_id: string | null; value: string | null }>(
        `SELECT id, status, ${kind === 'approvals' ? 'batch_id' : 'NULL AS batch_id'}, ${column} AS value FROM ${table} WHERE id COLLATE "C" > $1 ORDER BY id COLLATE "C" LIMIT 200`, [after]);
      for (const row of rows) {
        try { versions.set(row.id, rowVersion(row.status, row.batch_id, row.value === null ? null : this.cipher.decrypt(row.value, `${label}.${row.id}`))); }
        catch { /* written with another token: upload it again */ }
      }
      if (rows.length < 200) return versions;
      after = rows[rows.length - 1]!.id;
    }
  }
  async rowIds(kind: RelationalKind): Promise<string[]> {
    return (await this.p().query<{ id: string }>(`SELECT id::text AS id FROM ${RELATIONAL_TABLES[kind]}`)).rows.map((row) => row.id);
  }
  /** Removes rows by id (a conversation goes with its messages). Ids that are already gone are not an error. */
  async deleteRows(kind: RelationalKind, ids: readonly string[]): Promise<number> {
    let removed = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const client = await this.p().connect();
      try {
        await client.query('BEGIN');
        if (kind === 'studio_conversations') await client.query('DELETE FROM studio_messages WHERE conversation_id::text = ANY($1::text[])', [chunk]);
        removed += (await client.query(`DELETE FROM ${RELATIONAL_TABLES[kind]} WHERE id::text = ANY($1::text[])`, [chunk])).rowCount ?? 0;
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    return removed;
  }
  /** Stored rows exactly as they are (text columns still encrypted), with the table they came from. */
  async rawRows(kind: RelationalKind, ids: readonly string[]): Promise<Array<{ table: string; row: Record<string, unknown> }>> {
    const read = async (table: string, column: string) => (await this.p().query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${column}::text = ANY($1::text[])`, [ids])).rows.map((row) => ({ table, row }));
    return [...await read(RELATIONAL_TABLES[kind], 'id'), ...(kind === 'studio_conversations' ? await read('studio_messages', 'conversation_id') : [])];
  }
  /** Encrypted values for key rotation. */
  async *encryptedCells(): AsyncGenerator<EncryptedCell> {
    for (const { table, column, label } of ENCRYPTED_COLUMNS) {
      for (let after = ''; ;) {
        const { rows } = await this.p().query<{ id: string; value: string }>(`SELECT id::text AS id, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND id::text COLLATE "C" > $1 ORDER BY id::text COLLATE "C" LIMIT 200`, [after]);
        for (const row of rows) yield { scope: table, id: row.id, aad: `${label}.${row.id}`, value: row.value };
        if (rows.length < 200) break;
        after = rows[rows.length - 1]!.id;
      }
    }
  }
  /** Swaps one encrypted value, only if it is still the one that was read. */
  async replaceCell(cell: EncryptedCell, value: string): Promise<void> {
    const { table, column } = encryptedColumn(cell.scope);
    await this.p().query(`UPDATE ${table} SET ${column} = $1 WHERE id::text = $2 AND ${column} = $3`, [value, cell.id, cell.value]);
  }

  async dropDatabaseForTests(): Promise<void> {
    if (!/^jarvis_test_/.test(this.database)) throw new Error('refusing to drop a non-test database');
    await this.close();
    const adminUrl = new URL(this.url);
    adminUrl.pathname = '/postgres';
    const admin = new Client({ connectionString: adminUrl.href, connectionTimeoutMillis: 4000 });
    await admin.connect();
    try {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [this.database]);
      await admin.query(`DROP DATABASE IF EXISTS "${this.database}"`);
    } finally {
      await admin.end();
    }
  }
}
