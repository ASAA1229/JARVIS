/** Versioned, append-only schema migrations for the sqlite backend. Never edit a released migration. */
export interface Migration { version: number; name: string; sql: string }

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial-tables',
    sql: `
      CREATE TABLE memory_items (id TEXT PRIMARY KEY, layer TEXT NOT NULL, project TEXT, status TEXT NOT NULL, source TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE approvals (id TEXT PRIMARY KEY, queue TEXT NOT NULL, item_id TEXT NOT NULL, status TEXT NOT NULL, batch_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE batches (id TEXT PRIMARY KEY, queue TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE learning_events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, processed INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE metrics (id TEXT PRIMARY KEY, name TEXT NOT NULL, value REAL NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
    `,
  },
  {
    version: 2,
    name: 'lookup-indexes',
    sql: `
      CREATE INDEX idx_memory_items_layer ON memory_items (layer, status);
      CREATE INDEX idx_memory_items_project ON memory_items (project);
      CREATE INDEX idx_memory_items_source ON memory_items (source);
      CREATE INDEX idx_approvals_queue ON approvals (queue, status);
      CREATE INDEX idx_batches_queue ON batches (queue, created_at);
      CREATE INDEX idx_learning_events_pending ON learning_events (processed, kind);
      CREATE INDEX idx_metrics_name ON metrics (name, created_at);
    `,
  },
];
