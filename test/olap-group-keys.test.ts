import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { desc, sql } from 'drizzle-orm';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { countN, drizzle, olap, type DuckDBDatabase } from '../src/index.ts';

const sales = pgTable('sales', { region: text('region'), ts: timestamp('ts') });

let instance: DuckDBInstance;
let connection: DuckDBConnection;
let db: DuckDBDatabase;

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
  db = drizzle(connection);
  await connection.run(`create table sales as select * from (values
    ('a', timestamp '2024-01-05'), ('b', timestamp '2024-01-06'),
    ('a', timestamp '2024-02-01')) v(region, ts)`);
});
afterAll(() => {
  connection.closeSync();
  instance.closeSync();
});

const january = new Date('2024-01-01T00:00:00Z');
const february = new Date('2024-02-01T00:00:00Z');

test('a group key can hold a parameter', async () => {
  const month = sql<Date>`date_trunc(${'month'}, ${sales.ts})`.as('month');
  const rows = await olap(db)
    .from(sales)
    .groupBy([month])
    .measures({ n: countN() })
    .orderBy(sql`1`)
    .run();
  expect(rows).toEqual([
    { month: january, n: 2 },
    { month: february, n: 1 },
  ]);
});

test('a key aliased like a column groups by the expression', async () => {
  const ts = sql<Date>`date_trunc('month', ${sales.ts})`.as('ts');
  const rows = await olap(db)
    .from(sales)
    // An integer-like key moves to the front of the select list.
    .groupBy([ts, sql<string>`${sales.region}`.as('0')])
    .measures({ n: countN() })
    .orderBy(sql`1`, sql`2`)
    .run();
  expect(rows).toEqual([
    { 0: 'a', ts: january, n: 1 },
    { 0: 'a', ts: february, n: 1 },
    { 0: 'b', ts: january, n: 1 },
  ]);
  const totals = await olap(db)
    .from(sales)
    .groupBy([ts])
    .measures({ n: countN() })
    .orderBy(desc(sql`n`))
    .run();
  expect(totals).toEqual([
    { ts: january, n: 2 },
    { ts: february, n: 1 },
  ]);
});
