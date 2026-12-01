/**
 * Read-only SQL connector.
 *
 * SQLite is implemented with node:sqlite, opened read-only. Every statement is also validated:
 * one statement, SELECT / WITH only, with writes, DDL, PRAGMA, ATTACH, transactions and
 * extension loading rejected (comments and string literals are stripped before checking, so a
 * keyword inside a literal does not trip it and a keyword hidden behind a comment cannot slip by).
 * PostgreSQL, MySQL and SQL Server share the SqlConnector interface but need a client driver
 * dependency, which requires owner approval, so they fail with a clear error today.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RagError } from '../types.js';

export type SqlDriver = 'sqlite' | 'postgres' | 'mysql' | 'sqlserver';
export type SqlRow = Record<string, unknown>;

export interface SqlConnector {
  readonly driver: SqlDriver;
  query(sql: string, params?: Array<string | number | null>, maxRows?: number): Promise<SqlRow[]>;
  close(): Promise<void>;
}

export class SqlDriverNotApprovedError extends RagError {
  constructor(driver: string) {
    super(`The ${driver} connector needs a client driver dependency, which has not been approved. ` +
      'File an owner approval request with: node checks/check-dependency-approval.mjs --request', 'driver_not_approved');
    this.name = 'SqlDriverNotApprovedError';
  }
}

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|vacuum|reindex|truncate|grant|revoke|merge|call|exec|execute|begin|commit|rollback|savepoint|release|load_extension|into|analyze|set|upsert)\b/i;

export function stripSqlNoise(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/`[^`]*`/g, '``')
    .replace(/\[[^\]]*\]/g, '[]');
}

/** Throws unless the SQL is a single read-only SELECT/WITH statement. */
export function assertReadOnlySql(sql: string): void {
  if (typeof sql !== 'string' || !sql.trim() || sql.length > 20_000) throw new RagError('SQL must be a non-empty statement of at most 20000 characters.', 'sql_rejected');
  const bare = stripSqlNoise(sql).trim().replace(/;+\s*$/, '');
  if (bare.includes(';')) throw new RagError('Only a single SQL statement is allowed.', 'sql_rejected');
  if (!/^(select|with)\b/i.test(bare)) throw new RagError('Only read-only SELECT queries are allowed.', 'sql_rejected');
  // REPLACE(...) the string function is fine; REPLACE INTO is covered by INTO.
  const forbidden = FORBIDDEN.exec(bare);
  if (forbidden) throw new RagError(`The SQL keyword "${forbidden[1]!.toUpperCase()}" is not allowed in a read-only connector.`, 'sql_rejected');
}

export class SqliteReadOnlyConnector implements SqlConnector {
  readonly driver = 'sqlite' as const;
  private readonly db: DatabaseSync;

  constructor(databasePath: string, options: { approvedRoots?: string[] } = {}) {
    if (!isAbsolute(databasePath)) throw new RagError('The SQLite database path must be absolute.', 'invalid_config');
    if (!existsSync(databasePath) || !statSync(databasePath).isFile()) throw new RagError('SQLite database file does not exist.', 'invalid_config');
    if (options.approvedRoots) {
      const real = realpathSync(databasePath);
      const ok = options.approvedRoots.some((root) => {
        let r: string;
        try { r = realpathSync(resolve(root)); } catch { return false; }
        return real === r || real.startsWith(r.endsWith(sep) ? r : r + sep);
      });
      if (!ok) throw new RagError('The SQLite database is not inside an owner-approved folder.', 'forbidden_path');
    }
    this.db = new DatabaseSync(databasePath, { readOnly: true });
  }

  async query(sql: string, params: Array<string | number | null> = [], maxRows = 1000): Promise<SqlRow[]> {
    assertReadOnlySql(sql);
    const rows: SqlRow[] = [];
    for (const row of this.db.prepare(sql).iterate(...params)) {
      rows.push({ ...(row as SqlRow) });
      if (rows.length >= Math.min(maxRows, 10_000)) break;
    }
    return rows;
  }

  async close(): Promise<void> { try { this.db.close(); } catch { /* closed */ } }
}

export function createSqlConnector(driver: SqlDriver, database: string, options: { approvedRoots?: string[] } = {}): SqlConnector {
  if (driver === 'sqlite') return new SqliteReadOnlyConnector(database, options);
  if (driver === 'postgres' || driver === 'mysql' || driver === 'sqlserver') throw new SqlDriverNotApprovedError(driver === 'postgres' ? 'PostgreSQL' : driver === 'mysql' ? 'MySQL' : 'SQL Server');
  throw new RagError('Unknown SQL driver.', 'invalid_config');
}
