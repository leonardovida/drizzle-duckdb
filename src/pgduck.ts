import type { DuckDBConnectionPool } from './client.ts';

export interface PgDuckField {
  name: string;
}

export interface PgDuckQueryConfig {
  text: string;
  values?: unknown[];
  rowMode?: 'array';
}

export interface PgDuckQueryResult<TRow = unknown> {
  rows: TRow[];
  fields?: PgDuckField[];
  rowCount?: number | null;
}

export interface PgDuckClient {
  /**
   * Returns a result, or its rows. For SQL with several statements,
   * node-postgres returns one result per statement, and the last one is used.
   */
  query(
    query: string | PgDuckQueryConfig,
    values?: unknown[]
  ): Promise<PgDuckQueryResult | PgDuckQueryResult[] | unknown[]>;
  close?(): Promise<void> | void;
  end?(): Promise<void> | void;
}

export interface PgDuckPoolClient extends PgDuckClient {
  release(destroy?: boolean): void;
}

export interface PgDuckPool {
  connect(): Promise<PgDuckPoolClient>;
  close?(): Promise<void> | void;
  end?(): Promise<void> | void;
}

export function createPgDuckConnectionPool(
  pool: PgDuckPool
): DuckDBConnectionPool {
  return {
    acquire: () => pool.connect(),
    release(connection) {
      (connection as PgDuckPoolClient).release();
    },
    discard(connection) {
      // node-postgres evicts a client released with true. A failed rollback
      // can leave it in a transaction that must never reach the next caller.
      (connection as PgDuckPoolClient).release(true);
    },
    async close() {
      if (typeof pool.end === 'function') {
        await pool.end();
        return;
      }

      if (typeof pool.close === 'function') {
        await pool.close();
      }
    },
  };
}
