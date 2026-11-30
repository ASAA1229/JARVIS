/**
 * PostgreSQL / MySQL / SQL Server backends are declared but intentionally not implemented.
 *
 * Each needs a database driver package (pg, mysql2, mssql). Adding a dependency requires an explicit
 * owner approval (see the Configuration repository dependency-approval gate), so opening one of these
 * backends fails with a clear, machine-readable error instead of loading anything.
 */
import type { StorageBackendName, StorageRepository } from './repository.js';
import { SqliteRepository } from './sqliteRepository.js';

export type ExternalBackendName = Exclude<StorageBackendName, 'sqlite'>;

export const EXTERNAL_DRIVERS: Readonly<Record<ExternalBackendName, { driver: string; label: string }>> = {
  postgres: { driver: 'pg', label: 'PostgreSQL' },
  mysql: { driver: 'mysql2', label: 'MySQL' },
  sqlserver: { driver: 'mssql', label: 'SQL Server' },
};

export class DriverNotApprovedError extends Error {
  readonly code = 'driver_not_approved';
  constructor(readonly backend: ExternalBackendName) {
    const { driver, label } = EXTERNAL_DRIVERS[backend];
    super(`${label} storage: driver not approved. It requires an owner-approved driver dependency (${driver}); none is installed. File and approve a dependency request first.`);
  }
}

/** Placeholder that satisfies the repository contract at the type level and refuses to open. */
export class ExternalRepository {
  constructor(readonly backend: ExternalBackendName) {
    throw new DriverNotApprovedError(backend);
  }
}

export interface RepositoryOptions {
  backend?: StorageBackendName;
  /** sqlite: database file path or ':memory:'. External backends: connection string (unused until a driver is approved). */
  path: string;
  ownerControlToken: string;
}

export function createRepository(options: RepositoryOptions): StorageRepository {
  const backend = options.backend ?? 'sqlite';
  if (backend === 'sqlite') return new SqliteRepository({ path: options.path, ownerControlToken: options.ownerControlToken });
  if (backend in EXTERNAL_DRIVERS) throw new DriverNotApprovedError(backend);
  throw new Error(`Unknown storage backend "${String(backend)}".`);
}
