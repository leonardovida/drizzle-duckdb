import { sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  drizzle,
  duckDbList,
  duckDbMap,
  duckDbStruct,
  type DuckDBDatabase,
} from '../src/index.ts';

const items = pgTable('empty_values', {
  id: integer('id').primaryKey(),
  matrix: integer('matrix').array('[][]'),
  meta: duckDbStruct<{ a?: number; b?: string; sub?: { c?: number } }>('meta', {
    a: 'INTEGER',
    b: 'VARCHAR',
    sub: 'STRUCT (c INTEGER)',
  }),
});

let db: DuckDBDatabase;
beforeEach(async () => {
  db = await drizzle(':memory:');
  await db.execute(sql`create table empty_values (
    id integer primary key, matrix integer[][],
    meta struct(a integer, b varchar, sub struct(c integer)))`);
});
afterEach(() => db.close());

test('nested empty arrays bind in pg-core array columns', async () => {
  for (const [id, matrix] of [[[]], [[], [1]], [[1], []], []].entries()) {
    const [row] = await db.insert(items).values({ id, matrix }).returning();
    expect(row!.matrix).toEqual(matrix);
  }
});

test('an empty list binds in raw SQL and takes the type it is compared with', async () => {
  const [row] = await db.execute(sql`select
    ${sql.param([])}::integer[] as ints,
    list_has_all([1, 2], ${sql.param([])}) as has_all,
    ${sql.param([[], ['x']])} as lists`);
  expect(row).toEqual({ ints: [], has_all: true, lists: [[], ['x']] });
});

test('an empty object stores a struct whose fields are NULL', async () => {
  const [row] = await db.insert(items).values({ id: 1, meta: {} }).returning();
  expect(row!.meta).toEqual({ a: null, b: null, sub: null });
  const [second] = await db
    .insert(items)
    .values({ id: 2, meta: { a: 1, sub: {} } })
    .returning();
  expect(second!.meta).toEqual({ a: 1, b: null, sub: { c: null } });
});

test('appendRows() explains defaults it cannot evaluate', async () => {
  await db.execute(sql`create sequence ids`);
  await db.execute(
    sql`create table with_ids (id integer default nextval('ids'), name text)`
  );
  const withIds = pgTable('with_ids', {
    id: integer('id').default(sql`nextval('ids')`),
    name: text('name'),
  });
  await expect(db.appendRows(withIds, [{ name: 'a' }])).rejects.toThrow(
    /column "id" was left out.*db\.insert\(\)/
  );
  expect(await db.appendRows(withIds, [{ id: 1, name: 'a' }])).toBe(1);
});

test('appendRows() rejects a single row that is not in an array', async () => {
  await expect(
    db.appendRows(items, { id: 1 } as unknown as { id: number }[])
  ).rejects.toThrow('appendRows() takes an array of rows');
});

test('empty lists bind in every list column and append', async () => {
  const lists = pgTable('empty_lists', {
    id: integer('id').primaryKey(),
    tags: duckDbList<string>('tags', 'VARCHAR'),
    amounts: duckDbList<string>('amounts', 'DECIMAL(10, 2)'),
    points: duckDbList<{ x: number }>('points', 'STRUCT(x INTEGER)'),
    grid: duckDbList<number[]>('grid', 'INTEGER[]'),
    groups: duckDbMap<Record<string, number[]>>('groups', 'INTEGER[]', {
      mode: 'object',
    }),
    plain: integer('plain').array(),
  });
  await db.execute(sql`create table empty_lists (id integer primary key,
    tags varchar[], amounts decimal(10, 2)[], points struct(x integer)[],
    grid integer[][], groups map(varchar, integer[]), plain integer[])`);
  const row = {
    tags: [],
    amounts: [],
    points: [],
    grid: [[], [1]],
    groups: { a: [], b: [2] },
    plain: [],
  };
  await db.insert(lists).values({ id: 1, ...row });
  await db.appendRows(lists, [
    { id: 2, ...row },
    { id: 3, ...row, tags: ['x'], grid: [[]], groups: { a: [] } },
  ]);
  expect(await db.select().from(lists).orderBy(lists.id)).toEqual([
    { id: 1, ...row },
    { id: 2, ...row },
    { id: 3, ...row, tags: ['x'], grid: [[]], groups: { a: [] } },
  ]);
});
