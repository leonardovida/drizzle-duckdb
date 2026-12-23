import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  integer,
  pgTable,
} from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, bench } from 'vitest';
import { drizzle, type DuckDBDatabase } from '../../src/index.ts';

const readings = pgTable('readings', {
  id: integer('id'),
  value: doublePrecision('measurement'),
  valid: boolean('valid'),
});
const rows = Array.from({ length: 10_000 }, (_, id) => ({
  id,
  value: id / 4,
  valid: id % 2 === 0,
}));
let db: DuckDBDatabase;

beforeAll(async () => {
  db = await drizzle(':memory:', { pool: false });
  await db.execute(
    sql`create table readings(id integer, measurement double, valid boolean)`
  );
  await db.execute(
    sql`create table counters(id uinteger, measurement smallint, valid boolean)`
  );
});

const counters = pgTable('counters', {
  id: integer('id'),
  value: integer('measurement'),
  valid: boolean('valid'),
});
const counts = rows.map(({ id, valid }) => ({ id, valid, value: id - 5000 }));

bench(
  'append 10k mixed integer rows',
  async () => {
    await db.execute(sql`delete from counters`);
    await db.appendRows(counters, counts);
    const [check] = await db.execute(
      sql`select sum(measurement) as checksum from counters`
    );
    if (check?.checksum !== -5000n)
      throw new Error('Mixed integer checksum mismatch');
  },
  { time: 700 }
);

afterAll(async () => {
  await db.close();
});

bench(
  'append 10k numeric rows',
  async () => {
    await db.execute(sql`delete from readings`);
    const count = await db.appendRows(readings, rows);
    if (count !== rows.length) throw new Error('Incomplete append');
  },
  { time: 700 }
);
