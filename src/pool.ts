import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import {
  closeClientConnection,
  type DuckDBConnectionPool,
  type DuckDBExecutionClient,
} from './client.ts';

/** Pool size presets for different MotherDuck instance types */
export type PoolPreset =
  'pulse' | 'standard' | 'jumbo' | 'mega' | 'giga' | 'local' | 'memory';

/** Pool sizes optimized for each MotherDuck instance type */
export const POOL_PRESETS: Record<PoolPreset, number> = {
  pulse: 4, // Auto-scaling, ad-hoc analytics
  standard: 6, // Balanced ETL/ELT workloads
  jumbo: 8, // Complex queries, high-volume
  mega: 12, // Large-scale transformations
  giga: 16, // Maximum parallelism
  local: 8, // Local DuckDB file
  memory: 4, // In-memory testing
};

const DEFAULT_POOL_SIZE = 4;

export interface DuckDBPoolConfig {
  /** Maximum concurrent connections, at least 1. Defaults to 4. */
  size?: number;
  /** Queue wait timeout in ms, excluding connection creation/setup. Defaults to 30000. */
  acquireTimeout?: number;
  /** Maximum number of requests waiting for a connection. Defaults to 100. */
  maxWaitingRequests?: number;
  /**
   * Max time (ms) a connection may live before being recycled. `0` recycles a
   * connection after every use. Checked on acquire and release.
   */
  maxLifetimeMs?: number;
  /**
   * Max idle time (ms) before an idle connection is discarded. `0` discards
   * every idle connection. Checked on acquire and release, not by a timer.
   */
  idleTimeoutMs?: number;
}

/**
 * Resolve pool configuration to a concrete size.
 * Returns false if pooling is disabled.
 */
export function resolvePoolSize(
  pool: DuckDBPoolConfig | PoolPreset | false | undefined
): number | false {
  if (pool === false) return false;
  if (pool === undefined) return DEFAULT_POOL_SIZE;
  if (typeof pool === 'string') {
    // A misspelled preset would otherwise run with the default size.
    if (!Object.hasOwn(POOL_PRESETS, pool)) {
      throw new Error(
        `Unknown pool preset ${JSON.stringify(pool)}. Expected one of: ${Object.keys(POOL_PRESETS).join(', ')}.`
      );
    }
    return POOL_PRESETS[pool];
  }
  // Validate here too, so drizzle(path, { pool: { size } }) rejects the same
  // sizes createDuckDBConnectionPool() does instead of using the default.
  return resolveSize(pool.size);
}

export interface DuckDBConnectionPoolOptions extends DuckDBPoolConfig {
  /** Optional setup hook for newly created connections. */
  setup?: (connection: DuckDBConnection) => Promise<void>;
}

type ConnectionMetadata = {
  createdAt: number;
  lastUsedAt: number;
};

type PooledConnection = ConnectionMetadata & {
  connection: DuckDBConnection;
};

type WaitingRequest = {
  queuedAt: number | undefined;
  resolve: (conn: DuckDBConnection) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout> | undefined;
};

const POOL_CLOSED_MESSAGE = 'DuckDB connection pool is closed';

/** The largest delay setTimeout accepts. Larger values fire after 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve acquireTimeout. `0` and `Infinity` wait without a timeout, and
 * values above the setTimeout limit are clamped to it.
 */
function resolveAcquireTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return 30_000;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new Error(
      `acquireTimeout must be a non-negative number of milliseconds, 0 or Infinity for no timeout. Received ${String(value)}`
    );
  }
  if (value === 0 || value === Infinity) return undefined;
  return Math.min(value, MAX_TIMEOUT_MS);
}

function resolveMaxWaitingRequests(value: number | undefined): number {
  if (value === undefined) return 100;
  if (
    typeof value !== 'number' ||
    value < 0 ||
    (!Number.isInteger(value) && value !== Infinity)
  ) {
    throw new Error(
      `maxWaitingRequests must be a non-negative integer or Infinity. Received ${String(value)}`
    );
  }
  return value;
}

function resolveSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_POOL_SIZE;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new Error(
      `Pool size must be a finite number of at least 1. Received ${String(value)}`
    );
  }
  return Math.floor(value);
}

/** maxLifetimeMs and idleTimeoutMs: a non-negative number or Infinity. */
function resolveDuration(
  name: 'maxLifetimeMs' | 'idleTimeoutMs',
  value: number | undefined
): number | undefined {
  if (value === undefined || value === Infinity) return undefined;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new Error(
      `${name} must be a non-negative number of milliseconds or Infinity. Received ${String(value)}`
    );
  }
  return value;
}

/** Native leases expose DuckDB's query API without narrowing a pg client union. */
export interface DuckDBNativeConnectionPool extends DuckDBConnectionPool {
  size: number;
  acquire(): Promise<DuckDBConnection>;
  release(connection: DuckDBExecutionClient): Promise<void>;
  close(): Promise<void>;
  discard(connection: DuckDBExecutionClient): Promise<void>;
  stats(): DuckDBPoolStats;
}

export function createDuckDBConnectionPool(
  instance: DuckDBInstance,
  options: DuckDBConnectionPoolOptions = {}
): DuckDBNativeConnectionPool {
  const size = resolveSize(options.size);
  const acquireTimeout = resolveAcquireTimeout(options.acquireTimeout);
  const maxWaitingRequests = resolveMaxWaitingRequests(
    options.maxWaitingRequests
  );
  const maxLifetimeMs = resolveDuration('maxLifetimeMs', options.maxLifetimeMs);
  const idleTimeoutMs = resolveDuration('idleTimeoutMs', options.idleTimeoutMs);
  const setup = options.setup;
  const metadata = new WeakMap<DuckDBConnection, ConnectionMetadata>();

  const idle: PooledConnection[] = [];
  const leased = new Set<DuckDBConnection>();
  const waiting: WaitingRequest[] = [];
  let total = 0;
  let closed = false;
  // Track pending acquires to handle race conditions during close
  let pendingAcquires = 0;
  let created = 0;
  let recycled = 0;
  let discarded = 0;
  let closeErrors = 0;
  let queued = 0;
  let queueWaitMs = 0;
  let timedOut = 0;
  // Counts connections acquire() hands out or slots it reserves, so
  // serveWaiters() can tell whether a replacement acquire got capacity.
  let grants = 0;

  const decrementTotal = (): void => {
    total = Math.max(0, total - 1);
  };

  const createMetadata = (now: number): ConnectionMetadata => ({
    createdAt: now,
    lastUsedAt: now,
  });

  const readMetadata = (
    connection: DuckDBConnection,
    now: number
  ): ConnectionMetadata => metadata.get(connection) ?? createMetadata(now);

  const markConnectionUsed = (
    connection: DuckDBConnection,
    meta: ConnectionMetadata,
    lastUsedAt: number
  ): ConnectionMetadata => {
    const nextMeta = {
      createdAt: meta.createdAt,
      lastUsedAt,
    };
    metadata.set(connection, nextMeta);
    return nextMeta;
  };

  const closeQuietly = async (connection: DuckDBConnection): Promise<void> => {
    try {
      await closeClientConnection(connection);
    } catch {
      // The pool owns connections it closes. A close failure must not fail
      // the caller that released or acquired, so it is only counted.
      closeErrors += 1;
    }
  };

  /** Close a connection the pool owns and free its slot. Never rejects. */
  const discardConnection = async (
    connection: DuckDBConnection
  ): Promise<void> => {
    try {
      await closeQuietly(connection);
    } finally {
      decrementTotal();
      metadata.delete(connection);
    }
  };

  const finishQueueWait = (waiter: WaitingRequest): void => {
    if (waiter.queuedAt !== undefined) {
      queueWaitMs += Date.now() - waiter.queuedAt;
      waiter.queuedAt = undefined;
    }
  };

  const resolveWaiter = (
    waiter: WaitingRequest,
    connection: DuckDBConnection
  ): void => {
    clearTimeout(waiter.timeoutId);
    finishQueueWait(waiter);
    waiter.resolve(connection);
  };

  const rejectWaiter = (waiter: WaitingRequest, error: Error): void => {
    clearTimeout(waiter.timeoutId);
    finishQueueWait(waiter);
    waiter.reject(error);
  };

  const takeWaiter = (): WaitingRequest | undefined => {
    const waiter = waiting.shift();
    if (waiter) {
      clearTimeout(waiter.timeoutId);
      finishQueueWait(waiter);
    }
    return waiter;
  };

  const toError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error));

  const hasExceededMaxLifetime = (
    meta: ConnectionMetadata,
    now: number
  ): boolean => {
    if (maxLifetimeMs !== undefined && now - meta.createdAt >= maxLifetimeMs) {
      return true;
    }
    return false;
  };

  const shouldRecycleIdleConnection = (
    meta: ConnectionMetadata,
    now: number
  ): boolean => {
    if (hasExceededMaxLifetime(meta, now)) {
      return true;
    }
    if (idleTimeoutMs !== undefined && now - meta.lastUsedAt >= idleTimeoutMs) {
      return true;
    }
    return false;
  };

  const toPooledConnection = (
    connection: DuckDBConnection,
    meta: ConnectionMetadata
  ): PooledConnection => ({
    connection,
    createdAt: meta.createdAt,
    lastUsedAt: meta.lastUsedAt,
  });

  // The caller owns dequeueing and cancelling the timer. A replacement
  // failure belongs to this waiter's acquire, not to the releasing caller.
  const acquireForWaiter = (waiter: WaitingRequest): Promise<void> =>
    acquire().then(
      (connection) => resolveWaiter(waiter, connection),
      (error) => rejectWaiter(waiter, toError(error))
    );

  /**
   * Hand free capacity to queued waiters in arrival order. Each replacement
   * runs on its own, so the caller that freed the slot does not wait for
   * another caller's connection creation or setup.
   */
  const serveWaiters = (): void => {
    while (!closed && waiting.length > 0 && total < size) {
      const waiter = takeWaiter();
      if (!waiter) return;
      const grantsBefore = grants;
      void acquireForWaiter(waiter);
      // acquire() takes an idle connection or reserves a slot synchronously.
      // If it did neither, it is closing expired connections first, and the
      // next waiter must not overtake it.
      if (grants === grantsBefore) return;
    }
  };

  /**
   * Take every idle connection past maxLifetimeMs or idleTimeoutMs out of the
   * idle list, not only the one acquire() would pick next. Synchronous, so an
   * acquire with nothing to discard still reserves its slot without waiting.
   */
  const takeExpiredIdle = (): DuckDBConnection[] => {
    if (
      idle.length === 0 ||
      (maxLifetimeMs === undefined && idleTimeoutMs === undefined)
    ) {
      return [];
    }

    const now = Date.now();
    const expired: DuckDBConnection[] = [];
    let kept = 0;
    for (const pooled of idle) {
      if (shouldRecycleIdleConnection(pooled, now)) {
        expired.push(pooled.connection);
      } else {
        idle[kept] = pooled;
        kept += 1;
      }
    }
    idle.length = kept;
    recycled += expired.length;
    return expired;
  };

  const discardConnections = async (
    connections: DuckDBConnection[]
  ): Promise<void> => {
    await Promise.all(connections.map(discardConnection));
  };

  const acquire = async (): Promise<DuckDBConnection> => {
    if (closed) {
      throw new Error(POOL_CLOSED_MESSAGE);
    }

    const expired = takeExpiredIdle();
    const freed = expired.length;
    if (freed > 0) {
      await discardConnections(expired);
      if (closed) {
        throw new Error(POOL_CLOSED_MESSAGE);
      }
    }

    const pooled = idle.pop();
    if (pooled) {
      grants += 1;
      markConnectionUsed(pooled.connection, pooled, Date.now());
      leased.add(pooled.connection);
      if (freed > 0) serveWaiters();
      return pooled.connection;
    }

    if (total < size) {
      pendingAcquires += 1;
      total += 1;
      grants += 1;
      // This caller keeps the first freed slot. Waiters that queued while
      // expired connections were closing get the rest.
      if (freed > 0) serveWaiters();
      let slotReleased = false;
      try {
        const connection = await DuckDBConnection.create(instance);
        created += 1;
        if (setup) {
          try {
            await setup(connection);
          } catch (error) {
            await closeQuietly(connection);
            throw error;
          }
        }
        // Check if pool was closed during async connection creation
        if (closed) {
          await discardConnection(connection);
          slotReleased = true;
          throw new Error(POOL_CLOSED_MESSAGE);
        }
        const now = Date.now();
        metadata.set(connection, createMetadata(now));
        leased.add(connection);
        return connection;
      } catch (error) {
        if (!slotReleased) {
          decrementTotal();
          serveWaiters();
        }
        throw error;
      } finally {
        pendingAcquires -= 1;
      }
    }

    // Check queue limit before waiting
    if (waiting.length >= maxWaitingRequests) {
      throw new Error(
        `DuckDB connection pool queue is full (max ${maxWaitingRequests} waiting requests)`
      );
    }

    return await new Promise((resolve, reject) => {
      const waiter: WaitingRequest = {
        resolve,
        reject,
        timeoutId: undefined,
        queuedAt: Date.now(),
      };
      queued += 1;
      if (acquireTimeout !== undefined) {
        waiter.timeoutId = setTimeout(() => {
          // Remove this waiter from the queue
          const idx = waiting.indexOf(waiter);
          if (idx !== -1) {
            waiting.splice(idx, 1);
          }
          timedOut += 1;
          finishQueueWait(waiter);
          reject(
            new Error(
              `DuckDB connection pool acquire timeout after ${acquireTimeout}ms`
            )
          );
        }, acquireTimeout);
      }

      waiting.push(waiter);
    });
  };

  const release = async (connection: DuckDBConnection): Promise<void> => {
    if (!leased.delete(connection)) {
      return;
    }

    const now = Date.now();
    const meta = readMetadata(connection, now);

    if (closed) {
      await discardConnection(connection);
      return;
    }

    if (hasExceededMaxLifetime(meta, now)) {
      recycled += 1;
      await discardConnection(connection);
      serveWaiters();
      return;
    }

    const waiter = takeWaiter();
    if (waiter) {
      markConnectionUsed(connection, meta, now);
      leased.add(connection);
      resolveWaiter(waiter, connection);
      return;
    }

    // Sweep the other idle connections before adding this one, so a
    // connection released just now is first checked by the next acquire.
    const expired = takeExpiredIdle();

    // With idleTimeoutMs 0 a connection must not wait idle for a later
    // acquire or release to close it.
    if (idleTimeoutMs === 0) {
      recycled += 1;
      await discardConnections([...expired, connection]);
      serveWaiters();
      return;
    }

    const existingMeta = markConnectionUsed(connection, meta, now);
    idle.push(toPooledConnection(connection, existingMeta));

    if (expired.length > 0) {
      await discardConnections(expired);
      serveWaiters();
    }
  };

  /**
   * Close a leased connection instead of returning it to the pool, for
   * example when it may still hold an open transaction. Its slot goes to the
   * next waiter. Close failures are counted in stats().closeErrors.
   */
  const discard = async (connection: DuckDBExecutionClient): Promise<void> => {
    const nodeConnection = connection as DuckDBConnection;
    if (!leased.delete(nodeConnection)) {
      return;
    }

    discarded += 1;
    await discardConnection(nodeConnection);
    serveWaiters();
  };

  let closing: Promise<void> | undefined;
  const closeConnections = async (): Promise<void> => {
    closed = true;

    // Clear all waiting requests with their timeouts
    const waiters = waiting.splice(0, waiting.length);
    for (const waiter of waiters) {
      rejectWaiter(waiter, new Error(POOL_CLOSED_MESSAGE));
    }

    // Close all idle connections (use allSettled to ensure all are attempted)
    const toClose = idle.splice(0, idle.length);
    await Promise.allSettled(
      toClose.map((item) => closeClientConnection(item.connection))
    );
    total = Math.max(0, total - toClose.length);
    toClose.forEach((item) => metadata.delete(item.connection));

    // closeClientConnection interrupts a query still running on a leased
    // connection and waits (bounded) for it to settle before disconnecting,
    // so the caller's promise rejects instead of staying pending. A later
    // release() of these connections is a no-op.
    const active = Array.from(leased);
    leased.clear();
    await Promise.allSettled(
      active.map((connection) => closeClientConnection(connection))
    );
    total = Math.max(0, total - active.length);
    active.forEach((connection) => metadata.delete(connection));

    // Wait for pending acquires to complete (with a reasonable timeout)
    const maxWait = 5000;
    const start = Date.now();
    while (pendingAcquires > 0 && Date.now() - start < maxWait) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  return {
    acquire,
    release,
    discard,
    // Once the first close removes idle and leased connections from the
    // pool, later callers still need to wait for their disconnects.
    close: () => (closing ??= closeConnections()),
    size,
    stats: () => ({
      size,
      total,
      idle: idle.length,
      leased: leased.size,
      waiting: waiting.length,
      pending: pendingAcquires,
      created,
      recycled,
      discarded,
      closeErrors,
      queued,
      queueWaitMs,
      timedOut,
      closed,
    }),
  };
}

export interface DuckDBPoolStats {
  size: number;
  total: number;
  idle: number;
  leased: number;
  waiting: number;
  pending: number;
  created: number;
  recycled: number;
  /** Connections closed through discard(). */
  discarded: number;
  /** Failures while closing recycled or discarded connections. */
  closeErrors: number;
  queued: number;
  queueWaitMs: number;
  timedOut: number;
  closed: boolean;
}
