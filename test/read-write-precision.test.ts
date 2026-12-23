import { DuckDBInstance } from '@duckdb/node-api';
import { avg, eq, gt, max, sql, sum } from 'drizzle-orm';
import { integer, numeric, pgTable } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, duckDbTimestamp } from '../src/index.ts';

async function withDb(run: (db: ReturnType<typeof drizzle>) => Promise<void>) {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    await run(drizzle(connection));
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

test('sum() and max() of a DECIMAL keep every digit', () =>
  withDb(async (db) => {
    const t = pgTable('t', {
      amount: numeric('amount', { precision: 30, scale: 4 }),
    });
    await db.execute(sql`create table t (amount decimal(30, 4))`);
    await db
      .insert(t)
      .values([{ amount: '12345678901234567890.1200' }, { amount: '1.0000' }]);
    const read = () =>
      db
        .select({
          total: sum(t.amount),
          average: avg(t.amount),
          top: max(t.amount),
          raw: sql<number>`min(${t.amount})`,
        })
        .from(t);
    expect(await read()).toEqual([
      {
        total: '12345678901234567891.12',
        average: expect.any(String),
        top: '12345678901234567890.1200',
        raw: 1,
      },
    ]);
    await db.delete(t).where(gt(t.amount, '100'));
    expect(await read()).toEqual([
      { total: '1', average: '1', top: '1.0000', raw: 1 },
    ]);
  }));

test.each(['bind', 'literal'] as const)(
  'a Date read from DuckDB finds its own row (%s)',
  (bindMode) =>
    withDb(async (db) => {
      const events = pgTable('events', {
        id: integer('id'),
        at: duckDbTimestamp('at', { bindMode }),
      });
      await db.execute(sql`create table events as select * from (values
        (1, timestamp '2024-01-02 03:04:05.123456'),
        (2, timestamp '2024-01-02 03:04:05.123789')) v(id, "at")`);
      const [first] = await db.select().from(events).orderBy(events.at);
      const ids = (where: ReturnType<typeof eq>) =>
        db.select({ id: events.id }).from(events).where(where);
      expect(await ids(eq(events.at, first!.at!))).toEqual([{ id: 1 }]);
      // The next page starts after this row instead of repeating it.
      expect(await ids(gt(events.at, first!.at!))).toEqual([{ id: 2 }]);
      expect(await ids(sql`${events.at} = ${first!.at}`)).toEqual([{ id: 1 }]);
    })
);
