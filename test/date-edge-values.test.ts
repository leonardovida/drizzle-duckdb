import { DuckDBInstance } from '@duckdb/node-api';
import { and, defineRelations, eq, inArray, sql } from 'drizzle-orm';
import { date, integer, pgTable, timestamp } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { duckDbDate } from '../src/columns.ts';
import { drizzle, type DuckDBDatabase } from '../src/driver.ts';

const edges = pgTable('date_edges', {
  id: integer('id'),
  text: date('text'),
  value: date('value', { mode: 'date' }),
  duck: duckDbDate('duck'),
  at: timestamp('seen'),
});

describe('DATE edge values', () => {
  let db: DuckDBDatabase;

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(':memory:');
    db = drizzle(await instance.connect());
    await db.execute(sql`create table date_edges(id integer, text date, value date, duck date, seen timestamp);
      insert into date_edges values
        (1, '10000-01-01', '10000-01-01', '10000-01-01', '1969-12-31 23:59:59.999999'),
        (2, '0044-03-15 (BC)', '0044-03-15 (BC)', '0044-03-15 (BC)', '2024-01-01 10:00:00.123456'),
        (3, 'infinity', 'infinity', 'infinity', '2262-01-01 00:00:00.000001'),
        (4, '-infinity', '-infinity', '-infinity', '0001-01-01 00:00:00.5'),
        (5, '2024-02-29', '2024-02-29', '2024-02-29', null)`);
  });

  afterAll(async () => {
    await db.close();
  });

  const read = async (id: number) =>
    (
      await db
        .select()
        .from(edges)
        .where(sql`${edges.id} = ${id}`)
    )[0]!;

  test('string mode prints years past 9999 and BC years as DuckDB does', async () => {
    expect((await read(1)).text).toBe('10000-01-01');
    expect((await read(1)).duck).toBe('10000-01-01');
    expect((await read(2)).text).toBe('0044-03-15 (BC)');
    expect((await read(5)).text).toBe('2024-02-29');
    expect((await read(5)).value).toEqual(new Date('2024-02-29T00:00:00Z'));
  });

  test('infinite dates read as text instead of failing the query', async () => {
    const positive = await read(3);
    expect(positive.text).toBe('infinity');
    expect(positive.value).toBe('infinity');
    expect(positive.duck).toBe('infinity');
    const negative = await read(4);
    expect(negative.text).toBe('-infinity');
    expect(negative.value).toBe('-infinity');
    expect(
      await db.execute(
        sql`select 'infinity'::date as d, ['-infinity'::date] as l`
      )
    ).toEqual([{ d: 'infinity', l: ['-infinity'] }]);
  });

  test('duckDbDate() compares and writes a Date as its UTC day', async () => {
    const day = new Date('2024-02-29T15:30:00Z');
    const ids = (where: ReturnType<typeof eq>) =>
      db.select({ id: edges.id }).from(edges).where(where);
    expect(await ids(eq(edges.duck, day))).toEqual([{ id: 5 }]);
    expect(await ids(inArray(edges.duck, [day]))).toEqual([{ id: 5 }]);
    const bc = new Date('-000043-03-15T01:00:00Z');
    expect(await ids(eq(edges.duck, bc))).toEqual([{ id: 2 }]);

    await db.insert(edges).values({ id: 6, duck: day });
    await db.appendRows(edges, [{ id: 6, duck: day }]);
    expect(await ids(eq(edges.duck, '2024-02-29'))).toEqual([
      { id: 5 },
      { id: 6 },
      { id: 6 },
    ]);
    await expect(
      (async () => ids(eq(edges.duck, new Date(Number.NaN))))()
    ).rejects.toThrow('Invalid Date parameter');
  });

  test('timestamps floor to the millisecond inside and outside the fast path', async () => {
    expect((await read(1)).at).toEqual(new Date('1969-12-31T23:59:59.999Z'));
    expect((await read(2)).at).toEqual(new Date('2024-01-01T10:00:00.123Z'));
    expect((await read(3)).at).toEqual(new Date('2262-01-01T00:00:00.000Z'));
    expect((await read(4)).at).toEqual(new Date('0001-01-01T00:00:00.500Z'));
    expect(
      await db.execute(
        sql`select seen::varchar as text from date_edges where id = 1`
      )
    ).toEqual([{ text: '1969-12-31 23:59:59.999999' }]);
  });
});

test('string timestamps past 9999 and BC read as text DuckDB takes back', async () => {
  const eras = pgTable('eras', {
    id: integer('id'),
    ts: timestamp('ts', { mode: 'string' }),
    tz: timestamp('tz', { mode: 'string', withTimezone: true }),
    list: timestamp('list', { mode: 'string' }).array(),
    day: date('day'),
  });
  const instance = await DuckDBInstance.create(':memory:');
  const relations = defineRelations({ eras }, (r) => ({
    eras: { same: r.many.eras({ from: r.eras.id, to: r.eras.id }) },
  }));
  const db = drizzle(await instance.connect(), { relations });
  try {
    await db.execute(sql`create table eras(id integer, ts timestamp, tz timestamptz, list timestamp[], day date);
      set timezone = 'UTC';
      insert into eras select row_number() over (), x, x::timestamptz, [x], x::date
        from unnest([timestamp '12024-01-02 03:04:05.123456', timestamp '0044-03-15 (BC) 03:04:05.5']) t(x)`);
    const rows = await db.select().from(eras).orderBy(eras.id);
    expect(rows).toEqual([
      {
        id: 1,
        ts: '12024-01-02 03:04:05.123456',
        tz: '12024-01-02 03:04:05.123456+00',
        list: ['12024-01-02 03:04:05.123456'],
        day: '12024-01-02',
      },
      {
        id: 2,
        ts: '0044-03-15 (BC) 03:04:05.500',
        tz: '0044-03-15 (BC) 03:04:05.500+00',
        list: ['0044-03-15 (BC) 03:04:05.500'],
        day: '0044-03-15 (BC)',
      },
    ]);
    const nested = await db.query.eras.findMany({
      with: { same: true },
      orderBy: { id: 'asc' },
    });
    expect(nested.map((row) => row.same)).toEqual(rows.map((row) => [row]));

    await db.insert(eras).values(rows);
    await db.appendRows(eras, rows);
    for (const row of rows) {
      expect(await db.$count(eras, eq(eras.ts, row.ts!))).toBe(3);
      expect(await db.$count(eras, eq(eras.tz, row.tz!))).toBe(3);
      expect(await db.$count(eras, eq(eras.day, row.day!))).toBe(3);
    }
  } finally {
    await db.close();
  }
});

test('Dates past 9999 and BC can be written to and compared with pg-core columns', async () => {
  const eras = pgTable('eras', {
    ts: timestamp('ts'),
    tz: timestamp('tz', { withTimezone: true }),
    list: timestamp('list').array(),
    day: date('day', { mode: 'date' }),
  });
  const instance = await DuckDBInstance.create(':memory:');
  const db = drizzle(await instance.connect());
  try {
    await db.execute(sql`create table eras(ts timestamp, tz timestamptz, list timestamp[], day date);
      set timezone = 'America/New_York'`);
    for (const iso of [
      '-000043-03-15T03:04:05.120Z',
      '0000-02-29T00:00:00.000Z',
      '+012024-01-02T03:04:05.120Z',
      '0099-01-02T03:04:05.120Z',
    ]) {
      const at = new Date(iso);
      const day = new Date(iso.replace(/T.*/, 'T00:00:00.000Z'));
      const row = { ts: at, tz: at, list: [at], day };
      await db.insert(eras).values(row);
      await db.insert(eras).values({ ...row, day: at });
      await db.appendRows(eras, [row]);
      const match = and(
        eq(eras.ts, at),
        eq(eras.tz, at),
        eq(eras.list, [at]),
        eq(eras.day, at)
      );
      expect(await db.select().from(eras).where(match)).toEqual([
        row,
        row,
        row,
      ]);
      const prepared = db
        .select()
        .from(eras)
        .where(eq(eras.ts, sql.placeholder('at')))
        .prepare('at');
      expect(await prepared.execute({ at })).toHaveLength(3);
    }
  } finally {
    await db.close();
  }
});
