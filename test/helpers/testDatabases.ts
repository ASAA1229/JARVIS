/**
 * Throwaway databases for tests. Servers come only from JARVIS_TEST_* variables, never from .env or the normal JARVIS_*
 * settings, so these tests cannot reach the owner's data. Each call uses a new jarvis_test_* database, dropped at the end.
 */
import { randomUUID } from 'node:crypto';
import type { PersistenceConfig } from '../../src/persistence/config.js';
import { MongoDocStore } from '../../src/persistence/mongoStore.js';
import { MySqlStore } from '../../src/persistence/mysqlStore.js';
import { PostgresStore } from '../../src/persistence/postgresStore.js';

export const TEST_SERVERS = {
  postgres: process.env.JARVIS_TEST_POSTGRES_URL,
  mysql: process.env.JARVIS_TEST_MYSQL_URL,
  mongo: process.env.JARVIS_TEST_MONGODB_URI,
};

/** Skip reason, or false. In CI (JARVIS_REQUIRE_DB_TESTS=1) a missing server is a failure instead of a silent skip. */
export function needs(...names: Array<keyof typeof TEST_SERVERS>): string | false {
  const missing = names.filter((name) => !TEST_SERVERS[name]);
  if (!missing.length) return false;
  if (process.env.JARVIS_REQUIRE_DB_TESTS === '1') throw new Error(`Test database not configured: ${missing.join(', ')}`);
  return `no throwaway ${missing.join('/')} server configured (JARVIS_TEST_*)`;
}

export interface TestDatabases {
  config: PersistenceConfig;
  relational: PostgresStore | MySqlStore;
  mongo: MongoDocStore;
  drop(): Promise<void>;
}

export async function openTestDatabases(sql: 'postgres' | 'mysql', token: string): Promise<TestDatabases> {
  const database = `jarvis_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const url = new URL(TEST_SERVERS[sql]!);
  url.pathname = `/${database}`;
  const config: PersistenceConfig = {
    ...(sql === 'postgres' ? { postgresUrl: url.href } : { mysqlUrl: url.href }), mongoUri: TEST_SERVERS.mongo!, mongoDb: database, syncIntervalMs: 600_000,
  };
  const relational = sql === 'postgres' ? new PostgresStore(url.href, token) : new MySqlStore(url.href, token);
  const mongo = new MongoDocStore(TEST_SERVERS.mongo!, database, token);
  await relational.connect();
  await mongo.connect();
  return {
    config, relational, mongo,
    drop: async () => {
      await relational.dropDatabaseForTests();
      await mongo.dropDatabaseForTests();
      await relational.close();
      await mongo.close();
    },
  };
}
