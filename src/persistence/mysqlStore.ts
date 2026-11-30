/**
 * MySQL: structured records. Migrations create the database and tables; sensitive text columns are
 * AES-256-GCM encrypted with the owner-token-derived key (ColumnCipher), so a database dump alone
 * does not reveal chats. state_files holds byte-exact copies of JARVIS's own (already encrypted or
 * MAC-protected) state files so a lost data folder can be restored.
 */
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { ColumnCipher } from '../storage/columnCipher.js';
import type { StudioConversation } from '../studio/studioStore.js';

export const MYSQL_MIGRATIONS: Array<{ version: number; statements: string[] }> = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS state_files (
        name VARCHAR(255) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL, sha256 CHAR(64) NOT NULL,
        size_bytes BIGINT NOT NULL, mtime_ms BIGINT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB`,
      `CREATE TABLE IF NOT EXISTS studio_conversations (
        id CHAR(36) NOT NULL PRIMARY KEY, title_enc TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        use_for_training TINYINT(1) NOT NULL DEFAULT 0, message_count INT NOT NULL DEFAULT 0, INDEX idx_conv_updated (updated_at)) ENGINE=InnoDB`,
      `CREATE TABLE IF NOT EXISTS studio_messages (
        id CHAR(36) NOT NULL PRIMARY KEY, conversation_id CHAR(36) NOT NULL, role VARCHAR(16) NOT NULL,
        content_enc MEDIUMTEXT NOT NULL, created_at BIGINT NOT NULL, model VARCHAR(128) NULL, rating VARCHAR(8) NULL,
        INDEX idx_msg_conv (conversation_id, created_at)) ENGINE=InnoDB`,
      `CREATE TABLE IF NOT EXISTS approvals (
        id VARCHAR(128) NOT NULL PRIMARY KEY, queue VARCHAR(64) NOT NULL, item_id VARCHAR(128) NOT NULL, status VARCHAR(16) NOT NULL,
        batch_id VARCHAR(128) NULL, summary_enc TEXT NULL, created_at BIGINT NOT NULL, INDEX idx_appr_status (queue, status)) ENGINE=InnoDB`,
      `CREATE TABLE IF NOT EXISTS ide_captures (
        id VARCHAR(128) NOT NULL PRIMARY KEY, status VARCHAR(16) NOT NULL, source VARCHAR(64) NULL, key_id VARCHAR(64) NULL,
        received_at VARCHAR(40) NOT NULL, prompt_enc MEDIUMTEXT NULL, INDEX idx_cap_status (status)) ENGINE=InnoDB`,
    ],
  },
];

export interface ConversationRow { id: string; title: string; createdAt: number; updatedAt: number; useForTraining: boolean; messageCount: number }
export interface ApprovalRow { id: string; queue: string; itemId: string; status: string; batchId?: string | undefined; summary?: string | undefined; createdAt: number }
export interface CaptureRow { id: string; status: string; source?: string | undefined; keyId?: string | undefined; receivedAt: string; prompt?: string | undefined }

export class MySqlStore {
  private pool?: mysql.Pool;
  private readonly cipher: ColumnCipher;
  readonly database: string;

  constructor(private readonly url: string, ownerControlToken: string) {
    this.cipher = new ColumnCipher(ownerControlToken, 'JARVIS-DB-MYSQL-V1');
    this.database = new URL(url).pathname.slice(1);
  }

  /** Creates the database when missing, then applies pending migrations. */
  async connect(): Promise<void> {
    const parsed = new URL(this.url);
    const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname);
    // MySQL 8 defaults to caching_sha2_password, which over a non-TLS connection needs the server RSA key. On loopback that
    // exchange never leaves the machine, so it is allowed there; any other host must use TLS (?ssl=true in the URL).
    const base = {
      host: parsed.hostname.replace(/^[|]$/g, ''), port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), connectTimeout: 4000,
      ...(loopback ? { allowPublicKeyRetrieval: true } : {}),
      ...(parsed.searchParams.get('ssl') === 'true' ? { ssl: { minVersion: 'TLSv1.2' as const } } : {}),
    };
    const admin = await mysql.createConnection(base);
    try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${this.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); }
    finally { await admin.end(); }
    this.pool = mysql.createPool({ ...base, database: this.database, connectionLimit: 4, charset: 'utf8mb4' });
    await this.pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INT NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL) ENGINE=InnoDB');
    const [rows] = await this.pool.query('SELECT version FROM schema_migrations');
    const applied = new Set((rows as Array<{ version: number }>).map((r) => r.version));
    for (const migration of MYSQL_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      for (const statement of migration.statements) await this.pool.query(statement);
      await this.pool.query('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [migration.version, Date.now()]);
    }
  }

  private p(): mysql.Pool { if (!this.pool) throw new Error('MySQL store is not connected'); return this.pool; }
  async close(): Promise<void> { const pool = this.pool; this.pool = undefined; await pool?.end(); }
  async ping(): Promise<void> { await this.p().query('SELECT 1'); }
  async schemaVersion(): Promise<number> {
    const [rows] = await this.p().query('SELECT MAX(version) AS v FROM schema_migrations');
    return Number((rows as Array<{ v: number | null }>)[0]?.v ?? 0);
  }

  // ---- state files ----
  async fileHashes(): Promise<Map<string, string>> {
    const [rows] = await this.p().query('SELECT name, sha256 FROM state_files');
    return new Map((rows as Array<{ name: string; sha256: string }>).map((r) => [r.name, r.sha256]));
  }
  async putFile(name: string, content: Buffer, mtimeMs: number): Promise<string> {
    const sha = createHash('sha256').update(content).digest('hex');
    await this.p().query(
      'INSERT INTO state_files (name, content, sha256, size_bytes, mtime_ms, updated_at) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE content=VALUES(content), sha256=VALUES(sha256), size_bytes=VALUES(size_bytes), mtime_ms=VALUES(mtime_ms), updated_at=VALUES(updated_at)',
      [name, content, sha, content.length, Math.round(mtimeMs), Date.now()],
    );
    return sha;
  }
  async listFiles(): Promise<string[]> {
    const [rows] = await this.p().query('SELECT name FROM state_files ORDER BY name');
    return (rows as Array<{ name: string }>).map((r) => r.name);
  }
  async getFile(name: string): Promise<Buffer | undefined> {
    const [rows] = await this.p().query('SELECT content FROM state_files WHERE name = ?', [name]);
    const row = (rows as Array<{ content: Buffer }>)[0];
    return row ? Buffer.from(row.content) : undefined;
  }

  // ---- conversations ----
  async upsertConversation(conversation: StudioConversation): Promise<void> {
    const c = this.cipher;
    await this.p().query(
      'INSERT INTO studio_conversations (id, title_enc, created_at, updated_at, use_for_training, message_count) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE title_enc=VALUES(title_enc), updated_at=VALUES(updated_at), use_for_training=VALUES(use_for_training), message_count=VALUES(message_count)',
      [conversation.id, c.encrypt(conversation.title, `conv.title.${conversation.id}`), conversation.createdAt, conversation.updatedAt, conversation.useForTraining ? 1 : 0, conversation.messages.length],
    );
    for (const m of conversation.messages) {
      await this.p().query(
        'INSERT INTO studio_messages (id, conversation_id, role, content_enc, created_at, model, rating) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE content_enc=VALUES(content_enc), rating=VALUES(rating)',
        [m.id, conversation.id, m.role, c.encrypt(m.content, `msg.content.${m.id}`), m.createdAt, m.model ?? null, m.rating ?? null],
      );
    }
  }
  /** id -> `updatedAt:messageCount`, to skip conversations that have not changed. */
  async conversationStamps(): Promise<Map<string, string>> {
    const [rows] = await this.p().query('SELECT id, updated_at, message_count FROM studio_conversations');
    return new Map((rows as Array<{ id: string; updated_at: string | number; message_count: number }>).map((r) => [r.id, `${Number(r.updated_at)}:${Number(r.message_count)}`]));
  }
  async listConversations(): Promise<ConversationRow[]> {
    const [rows] = await this.p().query('SELECT * FROM studio_conversations ORDER BY updated_at DESC');
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id), title: this.cipher.decrypt(String(r.title_enc), `conv.title.${String(r.id)}`),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), useForTraining: Number(r.use_for_training) === 1, messageCount: Number(r.message_count),
    }));
  }
  async listMessages(conversationId: string): Promise<Array<{ id: string; role: string; content: string; createdAt: number }>> {
    const [rows] = await this.p().query('SELECT id, role, content_enc, created_at FROM studio_messages WHERE conversation_id = ? ORDER BY created_at', [conversationId]);
    return (rows as Array<Record<string, unknown>>).map((r) => ({ id: String(r.id), role: String(r.role), content: this.cipher.decrypt(String(r.content_enc), `msg.content.${String(r.id)}`), createdAt: Number(r.created_at) }));
  }

  // ---- approvals / captures ----
  async upsertApproval(a: ApprovalRow): Promise<void> {
    await this.p().query(
      'INSERT INTO approvals (id, queue, item_id, status, batch_id, summary_enc, created_at) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status), batch_id=VALUES(batch_id), summary_enc=VALUES(summary_enc)',
      [a.id, a.queue, a.itemId, a.status, a.batchId ?? null, a.summary ? this.cipher.encrypt(a.summary, `appr.summary.${a.id}`) : null, a.createdAt],
    );
  }
  async countApprovals(): Promise<number> { const [r] = await this.p().query('SELECT COUNT(*) AS n FROM approvals'); return Number((r as Array<{ n: number }>)[0]?.n ?? 0); }
  async upsertCapture(c: CaptureRow): Promise<void> {
    await this.p().query(
      'INSERT INTO ide_captures (id, status, source, key_id, received_at, prompt_enc) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status)',
      [c.id, c.status, c.source ?? null, c.keyId ?? null, c.receivedAt, c.prompt ? this.cipher.encrypt(c.prompt, `cap.prompt.${c.id}`) : null],
    );
  }
  async listCaptures(): Promise<CaptureRow[]> {
    const [rows] = await this.p().query('SELECT * FROM ide_captures ORDER BY received_at DESC');
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id), status: String(r.status), source: r.source ? String(r.source) : undefined, keyId: r.key_id ? String(r.key_id) : undefined,
      receivedAt: String(r.received_at), prompt: r.prompt_enc ? this.cipher.decrypt(String(r.prompt_enc), `cap.prompt.${String(r.id)}`) : undefined,
    }));
  }
  async dropDatabaseForTests(): Promise<void> {
    if (!/^jarvis_test_/.test(this.database)) throw new Error('refusing to drop a non-test database');
    await this.p().query(`DROP DATABASE IF EXISTS \`${this.database}\``);
  }
}
