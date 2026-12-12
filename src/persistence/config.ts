/** Database persistence settings. The connection strings hold credentials: they are read from the
 * environment only and must never be logged, echoed or written to a report. */
export interface PersistenceConfig {
  postgresUrl?: string;
  mysqlUrl?: string;
  mongoUri?: string;
  mongoDb: string;
  syncIntervalMs: number;
}

const DB_NAME = /^[A-Za-z0-9_]{1,48}$/;

export function readPersistenceConfig(env: NodeJS.ProcessEnv = process.env): PersistenceConfig {
  const postgresUrl = env.JARVIS_POSTGRES_URL?.trim() || undefined;
  const mysqlUrl = env.JARVIS_MYSQL_URL?.trim() || undefined;
  const mongoUri = env.MONGODB_URI?.trim() || undefined;
  const mongoDb = env.JARVIS_MONGODB_DB?.trim() || 'jarvis';
  if (!DB_NAME.test(mongoDb)) throw new Error('JARVIS_MONGODB_DB must be letters, digits or underscore');
  if (postgresUrl) {
    let parsed: URL;
    try { parsed = new URL(postgresUrl); } catch { throw new Error('JARVIS_POSTGRES_URL is not a valid PostgreSQL URL'); }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('JARVIS_POSTGRES_URL must use postgres:// or postgresql://');
    if (!DB_NAME.test(parsed.pathname.slice(1))) throw new Error('JARVIS_POSTGRES_URL must name a database made of letters, digits or underscore');
  }
  if (mysqlUrl) {
    let parsed: URL;
    try { parsed = new URL(mysqlUrl); } catch { throw new Error('JARVIS_MYSQL_URL is not a valid URL (mysql://user:password@host:port/database)'); }
    if (parsed.protocol !== 'mysql:') throw new Error('JARVIS_MYSQL_URL must start with mysql://');
    if (!DB_NAME.test(parsed.pathname.slice(1))) throw new Error('JARVIS_MYSQL_URL must name a database made of letters, digits or underscore');
  }
  const interval = Number(env.JARVIS_DB_SYNC_INTERVAL_MS ?? 15000);
  return {
    ...(postgresUrl ? { postgresUrl } : {}),
    ...(mysqlUrl ? { mysqlUrl } : {}),
    ...(mongoUri ? { mongoUri } : {}),
    mongoDb,
    syncIntervalMs: Number.isFinite(interval) ? Math.min(Math.max(interval, 1000), 600000) : 15000,
  };
}

/** Error text that cannot carry a connection string or password. */
export function safeDbError(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code;
  // Driver timeouts (pg "Query read timeout", "timeout exceeded when trying to connect", ...) carry no code; report the
  // class only, never the message, which may contain connection details.
  if (error instanceof Error && /time(?:d)?\s*out/i.test(error.message)) return 'TIMEOUT';
  return error instanceof Error ? error.name : 'error';
}
