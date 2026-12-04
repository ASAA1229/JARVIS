import pg from 'pg';
import mysql from 'mysql2/promise';
import { MongoClient } from 'mongodb';
import { readPersistenceConfig } from '../src/persistence/config.ts';

const { Client: PostgresClient } = pg;

function safeError(error) {
  const code = error?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : 'error';
}

async function probePostgres(connectionString) {
  const client = new PostgresClient({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function probeMysql(connectionString) {
  const connection = await mysql.createConnection(connectionString);
  try {
    await connection.query('SELECT 1');
  } finally {
    await connection.end().catch(() => undefined);
  }
}

async function probeMongo(uri, database) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
  try {
    await client.connect();
    await client.db(database).command({ ping: 1 });
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function check(name, configured, probe) {
  if (!configured) return [name, 'not_configured'];
  try {
    await probe();
    return [name, 'ok'];
  } catch (error) {
    return [name, `down:${safeError(error)}`];
  }
}

const config = readPersistenceConfig();
const { postgresUrl, mysqlUrl, mongoUri, mongoDb } = config;
const results = Object.fromEntries(await Promise.all([
  check('postgres', postgresUrl, () => probePostgres(postgresUrl)),
  check('mysql', mysqlUrl, () => probeMysql(mysqlUrl)),
  check('mongodb', mongoUri, () => probeMongo(mongoUri, mongoDb)),
]));

console.log(JSON.stringify({ status: Object.values(results).some((value) => value.startsWith('down:')) ? 'degraded' : 'ok', databases: results }, null, 2));
if (Object.values(results).some((value) => value.startsWith('down:'))) process.exitCode = 1;
