import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { eq, sql } from 'drizzle-orm';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  drizzle,
  duckDbArray,
  duckDbList,
  duckDbMap,
  duckDbStruct,
  duckDbUnion,
} from '../src/index.ts';

let instance: DuckDBInstance;
let connection: DuckDBConnection;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
  db = drizzle(connection);
});
afterEach(() => {
  connection.closeSync();
  instance.closeSync();
});

const objects = [{ a: 1 }, { b: 2 }];
const mixed = [{ a: 1 }, [1, 'x', null], 2, true, null, '{"s":1}'];
const mixedText = ['{"a":1}', '[1,"x",null]', '2', 'true', null, '{"s":1}'];

describe('JSON inside nested columns keeps each document as written', () => {
  test.each<[string, unknown, any, unknown]>([
    ['list', duckDbList('x', 'JSON'), objects, ['{"a":1}', '{"b":2}']],
    ['mixed list', duckDbList('x', 'JSON'), mixed, mixedText],
    ['nested list', duckDbList('x', 'JSON[]'), [mixed], [mixedText]],
    ['array', duckDbArray('x', 'JSON', 2), objects, ['{"a":1}', '{"b":2}']],
    [
      'struct',
      duckDbStruct('x', { j: 'JSON', l: 'JSON[]' }),
      { j: mixed, l: mixed },
      {
        j: JSON.stringify(mixed),
        l: mixedText,
      },
    ],
    [
      'struct list',
      duckDbList('x', 'STRUCT(j JSON)'),
      [{ j: { a: 1 } }, { j: { b: 2 } }],
      [{ j: '{"a":1}' }, { j: '{"b":2}' }],
    ],
    [
      'map',
      duckDbMap('x', 'JSON'),
      { a: { x: 1 }, b: { y: 2 }, c: [1, 'z'] },
      [
        { key: 'a', value: '{"x":1}' },
        { key: 'b', value: '{"y":2}' },
        { key: 'c', value: '[1,"z"]' },
      ],
    ],
    [
      'union',
      duckDbUnion('x', { j: 'JSON', i: 'INTEGER' }),
      { tag: 'j', value: mixed },
      { tag: 'j', value: JSON.stringify(mixed) },
    ],
  ])('%s', async (_, column, value, stored) => {
    const t = pgTable('t', {
      id: integer('id'),
      x: column as ReturnType<typeof duckDbList>,
    });
    await connection.run(`create table t (id integer, x ${t.x.getSQLType()})`);
    await db.insert(t).values({ id: 1, x: value });
    const [row] = await db.select().from(t);
    expect(row!.x).toEqual(stored);

    // Inlined params write the same documents.
    const target = sql.param(value, t.x);
    await db.execute(
      sql`insert into ${t} values (3, ${target})`.inlineParams()
    );

    // What was read can be written back and compared.
    await db.insert(t).values({ id: 2, x: row!.x });
    await db.update(t).set({ x: value }).where(eq(t.id, 1));
    expect(
      await db.execute(sql`select count(distinct x::varchar)::int as n from t`)
    ).toEqual([{ n: 1 }]);
  });
});

test('appendRows() takes lists and maps of JSON documents', async () => {
  const t = pgTable('t', {
    l: duckDbList<unknown>('l', 'JSON'),
    m: duckDbMap<Record<string, unknown>>('m', 'JSON', { mode: 'object' }),
  });
  await connection.run('create table t (l json[], m map(varchar, json))');
  await db.appendRows(t, [{ l: mixed, m: { a: { x: 1 }, b: [1, 'y'] } }]);
  expect(await db.select().from(t)).toEqual([
    { l: mixedText, m: { a: '{"x":1}', b: '[1,"y"]' } },
  ]);
});
