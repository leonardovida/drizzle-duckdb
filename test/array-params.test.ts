import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { arrayContains, eq, relations, sql } from 'drizzle-orm';
import {
  bigint,
  date,
  inet,
  integer,
  interval,
  numeric,
  pgTable,
  text,
  time,
  timestamp,
} from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { drizzle, duckDbStruct } from '../src/index.ts';

let instance: DuckDBInstance;
let connection: DuckDBConnection;

beforeEach(async () => {
  instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
});
afterEach(() => {
  connection.closeSync();
  instance.closeSync();
});

test('array placeholders are cast like array values', async () => {
  const db = drizzle(connection);
  const t = pgTable('t', { days: date('days').array(), note: text('note') });
  await connection.run(`create table t (days date[], note varchar);
    insert into t values (['2024-01-02', '2024-01-03'], '$1')`);
  const insert = db
    .insert(t)
    .values({ days: sql.placeholder('days'), note: sql`'$2'` })
    .prepare('q');
  await insert.execute({ days: ['2024-01-04'] });
  await insert.execute({ days: [] });
  expect(
    await db
      .select()
      .from(t)
      .where(sql`${arrayContains(t.days, ['2024-01-03'])} and '$1' = ${t.note}`)
  ).toEqual([{ days: ['2024-01-02', '2024-01-03'], note: '$1' }]);
  expect(await db.select().from(t).where(eq(t.note, '$2'))).toEqual([
    { days: ['2024-01-04'], note: '$2' },
    { days: [], note: '$2' },
  ]);
});

test('appendRows() takes array columns, also empty and nested ones', async () => {
  const db = drizzle(connection);
  const t = pgTable('t', {
    id: integer('id'),
    names: text('names').array(),
    grid: integer('grid').array().array(),
    days: date('days').array(),
  });
  await connection.run(
    'create table t (id integer, names varchar[], grid integer[][], days date[])'
  );
  const rows = [
    { id: 1, names: ['a,b', '{c}', 'd"e'], grid: [[1, 2], [3]], days: [] },
    { id: 2, names: [], grid: [[]], days: ['2024-01-02'] },
    { id: 3, names: null, grid: null, days: null },
  ];
  await db.appendRows(t, rows);
  expect(await db.select().from(t).orderBy(t.id)).toEqual(rows);
});

test('appended time zone, interval and inet text matches an insert', async () => {
  const db = drizzle(connection);
  const t = pgTable('t', {
    id: integer('id'),
    at: timestamp('at', { withTimezone: true, mode: 'string' }),
    time: time('time', { withTimezone: true }),
    gap: interval('gap'),
    ip: inet('ip'),
  });
  await connection.run(`install inet; load inet;
    set timezone = 'America/New_York';
    create table t (id integer, "at" timestamptz, time timetz, gap interval, ip inet)`);
  const row = {
    at: '2024-02-03 04:05:06+05',
    time: '12:00:00+02',
    gap: '1 day 02:00:00',
    ip: '10.0.0.1',
  };
  await db.insert(t).values({ id: 1, ...row });
  await db.appendRows(t, [{ id: 2, ...row }]);
  const [inserted, appended] = await db.select().from(t).orderBy(t.id);
  expect(appended).toEqual({ ...inserted, id: 2 });
  expect(new Date(appended!.at!)).toEqual(new Date('2024-02-02T23:05:06Z'));
});

test('numeric and bigint arrays of a relation keep every digit', async () => {
  const parents = pgTable('parents', { id: integer('id') });
  const items = pgTable('items', {
    parentId: integer('parent_id'),
    amounts: numeric('amounts', { precision: 30, scale: 4 }).array(),
    ids: bigint('ids', { mode: 'bigint' }).array(),
  });
  const schema = {
    parents,
    items,
    parentItems: relations(parents, ({ many }) => ({ items: many(items) })),
    itemParent: relations(items, ({ one }) => ({
      parent: one(parents, {
        fields: [items.parentId],
        references: [parents.id],
      }),
    })),
  };
  const db = drizzle(connection, { schema });
  await connection.run(`create table parents as select 1 as id;
    create table items as select 1 as parent_id,
      [12345678901234567890.1200, null]::decimal(30, 4)[] as amounts,
      [9007199254740993, null]::bigint[] as ids`);
  const query = db.query.parents
    .findMany({ with: { items: { limit: sql.placeholder('count') } } })
    .prepare('q');
  expect(await query.execute({ count: 5 })).toEqual([
    {
      id: 1,
      items: [
        {
          parentId: 1,
          amounts: ['12345678901234567890.1200', null],
          ids: [9007199254740993n, null],
        },
      ],
    },
  ]);
});

test('text with a NUL character is stored inside a struct', async () => {
  const db = drizzle(connection);
  const t = pgTable('t', {
    s: duckDbStruct<{ a: string }>('s', { a: 'TEXT' }),
  });
  await connection.run('create table t (s struct(a varchar))');
  await db.insert(t).values({ s: { a: "x\0y'z" } });
  expect(await db.select().from(t)).toEqual([{ s: { a: "x\0y'z" } }]);
});
