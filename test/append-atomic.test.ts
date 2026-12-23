import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { count } from 'drizzle-orm';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'vitest';
import {
  createDuckDBConnectionPool,
  drizzle,
  duckDbTimestamp,
} from '../src/index.ts';

const numbers = pgTable('numbers', { id: integer('id') });
// The appender writes its buffer to the table every 204,800 rows.
const rows = Array.from({ length: 205_000 }, (_, id) => ({ id }));
const failing = [...rows.slice(1), { id: 'x' as unknown as number }];

describe('appendRows() past the size of the appender buffer', () => {
  let instance: DuckDBInstance;
  let connection: DuckDBConnection;
  let db: ReturnType<typeof drizzle>;
  const stored = async () =>
    (await db.select({ count: count() }).from(numbers))[0]!.count;

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    db = drizzle(connection);
  });
  beforeEach(() =>
    connection.run('create or replace table numbers (id integer)')
  );
  afterAll(() => {
    connection.closeSync();
    instance.closeSync();
  });

  test('a failing row leaves no rows behind', async () => {
    await expect(db.appendRows(numbers, failing)).rejects.toThrow(/INT32/);
    expect(await stored()).toBe(0);
    expect(await db.appendRows(numbers, rows)).toBe(rows.length);
    expect(await stored()).toBe(rows.length);
  });

  test('a failing row leaves no rows behind with a pool', async () => {
    const pool = createDuckDBConnectionPool(instance, { size: 2 });
    try {
      const pooled = drizzle(pool);
      await expect(pooled.appendRows(numbers, failing)).rejects.toThrow(
        /INT32/
      );
      expect(await stored()).toBe(0);
    } finally {
      await pool.close();
    }
  });

  test('the rows belong to a transaction that is already open', async () => {
    await db
      .transaction(async (tx) => {
        await tx.appendRows(numbers, rows);
        await db.appendRows(numbers, rows);
        throw new Error('undo');
      })
      .catch(() => {});
    expect(await stored()).toBe(0);

    await db.execute('begin');
    await db.appendRows(numbers, rows);
    expect(await stored()).toBe(rows.length);
    await db.execute('rollback');
    expect(await stored()).toBe(0);
  });
});

// Bun defaults to literals, so these columns must not need bound params.
test('appendRows() takes timestamps that columns write as literals', async () => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    const db = drizzle(connection);
    const events = pgTable('events', {
      naive: duckDbTimestamp('naive', { bindMode: 'literal' }),
      zoned: duckDbTimestamp('zoned', {
        withTimezone: true,
        bindMode: 'literal',
      }),
      seconds: duckDbTimestamp('seconds', { duckDbType: 'TIMESTAMP_S' }),
      millis: duckDbTimestamp('millis', { duckDbType: 'TIMESTAMP_MS' }),
      nanos: duckDbTimestamp('nanos', {
        duckDbType: 'TIMESTAMP_NS',
        mode: 'string',
      }),
    });
    await connection.run(`set timezone = 'Asia/Tokyo';
      create table events (naive timestamp, zoned timestamptz,
        seconds timestamp_s, millis timestamp_ms, nanos timestamp_ns)`);
    const row = {
      naive: new Date('2024-02-03T04:05:06.789Z'),
      zoned: '2024-02-03 04:05:06.789+02',
      seconds: new Date('2024-02-03T04:05:06Z'),
      millis: '2024-02-03 04:05:06.789+02',
      nanos: '2024-02-03 04:05:06.123456789',
    };
    await db.insert(events).values(row);
    await db.appendRows(events, [row]);
    const [inserted, appended] = await db.select().from(events);
    expect(appended).toEqual(inserted);
    expect(appended!.naive).toEqual(row.naive);
    expect(appended!.nanos).toBe(row.nanos);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});
