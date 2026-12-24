import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { eq, sql } from 'drizzle-orm';
import { pgTable } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  drizzle,
  duckDbArray,
  duckDbList,
  duckDbMap,
  duckDbStruct,
  duckDbUnion,
} from '../src/index.ts';
import { normalizeTypeLiteral, parseStructFields } from '../src/introspect.ts';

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

describe('values read from nested columns can be written back', () => {
  test.each([
    ['TIME list', duckDbList('x', 'TIME'), `[time '10:00:00.5', null]`],
    ['TIME array', duckDbArray('x', 'TIME', 1), `[time '10:00:00']`],
    ['INTERVAL list', duckDbList('x', 'INTERVAL'), `[interval '1 month 2 us']`],
    [
      'TIMETZ list',
      duckDbList('x', 'TIME WITH TIME ZONE'),
      `['10:00:00+02'::timetz]`,
    ],
    ['TIME map', duckDbMap('x', 'TIME'), `map {'a': time '10:00:00'}`],
    [
      'struct',
      duckDbStruct('x', { t: 'TIME', i: 'INTERVAL', l: 'TIME[]' }),
      `{t: time '10:00:00', i: interval 3 day, l: [time '00:00:01']}`,
    ],
    [
      'struct list',
      duckDbList('x', 'STRUCT(t TIME, i INTERVAL)'),
      `[{t: time '10:00:00', i: interval 3 day}]`,
    ],
    [
      'maps in a struct',
      duckDbStruct('x', {
        m: 'MAP(VARCHAR, INTEGER)',
        e: 'MAP(VARCHAR, INTEGER)',
        d: 'MAP(DATE, STRUCT(a INTEGER))',
        j: 'MAP(VARCHAR, JSON)',
      }),
      `{m: map {'a': 1, 'b': null}, e: map {},
        d: map {date '2024-01-02': {a: 1}}, j: map {'k': '{"x":1}'::json}}`,
    ],
    ...(['DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIMESTAMP_NS'] as const).flatMap(
      (type) => {
        const items = `['infinity'::${type}, '2024-01-02'::${type}, null]`;
        return [
          [`${type} list with infinity`, duckDbList('x', type), items],
          [`${type} array with infinity`, duckDbArray('x', type, 3), items],
          [
            `nested ${type} list with infinity`,
            duckDbList('x', `${type}[]`),
            `[['2024-01-02'::${type}], ['-infinity'::${type}], null]`,
          ],
          [
            `${type} map with infinity`,
            duckDbMap('x', type),
            `map {'a': '2024-01-02'::${type}, 'b': 'infinity'::${type}}`,
          ],
        ] as [string, unknown, string][];
      }
    ),
    [
      'unions in a struct',
      duckDbStruct('x', {
        u: 'UNION(n INTEGER, "a ""b" STRUCT(t TIME))',
        l: 'UNION(n INTEGER, s VARCHAR)[]',
      }),
      `{u: union_value("a ""b" := {t: time '10:00:00'}),
        l: [union_value(n := 1)::union(n integer, s varchar), union_value(s := 'x'), null]}`,
    ],
    [
      'union list',
      duckDbList('x', 'UNION(n INTEGER, s VARCHAR)'),
      `[union_value(n := 1)::union(n integer, s varchar), union_value(s := 'x'), null]`,
    ],
    [
      'union map',
      duckDbMap('x', 'UNION(n INTEGER, s VARCHAR)'),
      `map {'a': union_value(n := 1)::union(n integer, s varchar), 'b': union_value(s := 'x')}`,
    ],
    [
      'union in a union',
      duckDbUnion('x', { u: 'UNION(n INTEGER, s VARCHAR)', i: 'INTEGER' }),
      `union_value(u := union_value(s := 'x')::union(n integer, s varchar))`,
    ],
    [
      'map list',
      duckDbList('x', 'MAP(VARCHAR, INTEGER)'),
      `[map {'a': 1}, null]`,
    ],
    [
      'nested map',
      duckDbMap('x', 'MAP(VARCHAR, INTEGER)'),
      `map {'o': map {'a': 1}}`,
    ],
    [
      'struct with microseconds',
      duckDbStruct('x', {
        t: 'TIMESTAMP',
        z: 'TIMESTAMPTZ',
        l: 'TIMESTAMP[]',
        m: 'STRUCT(t TIMESTAMP)[]',
      }),
      `{t: timestamp '2024-01-02 03:04:05.123456',
        z: timestamptz '1969-01-02 03:04:05.123456+00',
        l: [timestamp '2024-01-02 03:04:05.000001'],
        m: [{t: timestamp '2024-01-02 03:04:05.999999'}]}`,
    ],
  ])('%s', async (_, column, literal) => {
    const table = pgTable('t', { x: column as ReturnType<typeof duckDbList> });
    await connection.run(`create table t (x ${table.x.getSQLType()});
      insert into t select ${literal}`);
    const [row] = await db.select().from(table);
    await db.insert(table).values(row!);
    const [{ distinct }] = await db.execute<{ distinct: bigint }>(
      sql`select count(distinct x::varchar) as "distinct" from t`
    );
    expect(await db.$count(table)).toBe(2);
    expect(Number(distinct)).toBe(1);
  });
});

test('duckDbMap() takes objects, Maps and { key, value } entries', async () => {
  const t = pgTable('t', {
    m: duckDbMap<Record<string, number>>('m', 'INTEGER', { mode: 'object' }),
  });
  await connection.run('create table t (m map(varchar, integer))');
  type Value = Record<string, number>;
  await db
    .insert(t)
    .values([
      { m: { a: 1 } },
      { m: new Map([['a', 1]]) as unknown as Value },
      { m: [{ key: 'a', value: 1 }] as unknown as Value },
    ]);
  await db.appendRows(t, [{ m: new Map([['a', 1]]) as unknown as Value }]);
  expect(await db.select().from(t)).toEqual(Array(4).fill({ m: { a: 1 } }));
  await expect(
    (async () => db.insert(t).values({ m: [1] as unknown as Value }))()
  ).rejects.toThrow(/duckDbMap\(\) needs/);
});

test('type names keep the spaces and line breaks inside quotes', async () => {
  const type = `STRUCT("a  b"   TIMESTAMP[],  "c\nd" ENUM('x  y'))[]`;
  expect(normalizeTypeLiteral(type)).toBe(
    `STRUCT("a  b" TIMESTAMP[], "c\nd" ENUM('x  y'))[]`
  );
  expect(parseStructFields(`"a  b" DATE, "c\nd" STRUCT("e\nf" INT)`)).toEqual([
    { name: 'a  b', type: 'DATE' },
    { name: 'c\nd', type: 'STRUCT("e\nf" INT)' },
  ]);

  // The element type decides how a Date is written.
  const t = pgTable('t', {
    s: duckDbStruct('s', {
      o: 'STRUCT("a\nb" TIMESTAMP[])' as 'STRUCT(a DATE)',
    }),
  });
  await connection.run(`set timezone = 'Asia/Tokyo';
    create table t (s struct(o struct("a\nb" timestamp[])))`);
  const at = new Date('2024-01-01T00:00:00Z');
  await db.insert(t).values({ s: { o: { 'a\nb': [at] } } });
  const [row] = await db.select().from(t);
  expect(row!.s).toEqual({ o: { 'a\nb': [at] } });
});

test('a JS Map writes a MAP nested in another column', async () => {
  const t = pgTable('t', {
    s: duckDbStruct<{ m: unknown }>('s', { m: 'MAP(VARCHAR, INTEGER)' }),
    l: duckDbList<unknown>('l', 'MAP(VARCHAR, INTEGER)'),
    m: duckDbMap<Record<string, unknown>>('m', 'MAP(VARCHAR, INTEGER)'),
  });
  await connection.run(
    `create table t (s ${t.s.getSQLType()}, l ${t.l.getSQLType()}, m ${t.m.getSQLType()})`
  );
  const map = new Map([['a', 1]]);
  await db.insert(t).values({ s: { m: map }, l: [map], m: { o: map } });
  const entries = [{ key: 'a', value: 1 }];
  expect(await db.select().from(t)).toEqual([
    { s: { m: entries }, l: [entries], m: [{ key: 'o', value: entries }] },
  ]);
});

test('duckDbStruct() compares every field with its declared type', async () => {
  const t = pgTable('t', {
    s: duckDbStruct<Record<string, unknown>>('s', {
      t: 'TIME',
      d: 'DECIMAL(10, 3)',
      z: 'TIMESTAMPTZ',
      l: 'TIME[]',
    }),
  });
  await connection.run(`create table t (s ${t.s.getSQLType()});
    insert into t values ({t: '10:00:00', d: 1.5, z: '2024-01-02 03:04:05.5+00', l: ['10:00:00']})`);
  const [row] = await db.select().from(t);
  expect(await db.$count(t, eq(t.s, row!.s!))).toBe(1);
  const { l, z, d, t: time } = row!.s!;
  expect(await db.$count(t, eq(t.s, { l, z, d, t: time }))).toBe(1);
  expect(await db.$count(t, eq(t.s, { ...row!.s, d: 1.501 }))).toBe(0);
});

test('a timestamp list mixing Dates and text keeps instants', async () => {
  const t = pgTable('t', { x: duckDbList<unknown>('x', 'TIMESTAMPTZ') });
  await connection.run(
    `create table t (x timestamptz[]); set timezone = 'America/New_York'`
  );
  const row = { x: [new Date('2024-01-02T03:04:05.5Z'), 'infinity'] };
  await db.insert(t).values(row);
  await db.appendRows(t, [row]);
  expect(await db.select().from(t)).toEqual([row, row]);
  expect(await db.$count(t, eq(t.x, row.x))).toBe(2);
});

// Written from the bigint nanoseconds that nested TIME_NS values read as.
// @duckdb/node-api 1.4 cannot read them, so this compares their text.
test('nested TIME_NS columns take bigint nanoseconds', async () => {
  const ns = 86_399_000_456_789n;
  const cases: [unknown, unknown][] = [
    [duckDbList('x', 'TIME_NS'), [ns, null]],
    [duckDbArray('x', 'TIME_NS', 1), [ns]],
    [duckDbList('x', 'TIME_NS[]'), [[ns], []]],
    [duckDbMap('x', 'TIME_NS'), { a: ns }],
    [duckDbStruct('x', { t: 'TIME_NS' }), { t: ns }],
    [duckDbUnion('x', { t: 'TIME_NS' }), { tag: 't', value: ns }],
  ];
  for (const [column, x] of cases) {
    const t = pgTable('t', { x: column as ReturnType<typeof duckDbList> });
    await connection.run(`create or replace table t (x ${t.x.getSQLType()})`);
    await db.insert(t).values({ x: x as unknown[] });
    const [row] = await db.execute<{ x: string }>(
      sql`select x::varchar as x from t`
    );
    expect(row!.x).toContain('23:59:59.000456789');
  }
});

test('nested BIT columns write back the bytes they read as', async () => {
  const bits = `'10101'::bit`;
  const cases: [unknown, string][] = [
    [duckDbList('x', 'BIT'), `[${bits}, '11110000'::bit, null]`],
    [duckDbArray('x', 'BIT', 1), `[${bits}]`],
    [duckDbList('x', 'BIT[]'), `[[${bits}], []]`],
    [duckDbMap('x', 'BIT'), `map {'a': ${bits}}`],
    [duckDbStruct('x', { b: 'BIT[]' }), `{'b': [${bits}]}`],
    [duckDbUnion('x', { b: 'BIT' }), `union_value(b := ${bits})`],
  ];
  for (const [column, literal] of cases) {
    const t = pgTable('t', { x: column as ReturnType<typeof duckDbList> });
    await connection.run(`create or replace table t (x ${t.x.getSQLType()});
      insert into t select ${literal}`);
    const [row] = await db.select().from(t);
    await db.insert(t).values(row!);
    expect(
      await db.execute(sql`select distinct x::varchar as x from t`)
    ).toHaveLength(1);
  }
});

test('lists and maps take integers past the HUGEINT range', async () => {
  const large = 2n ** 128n - 1n;
  const cases: [unknown, unknown][] = [
    [duckDbList('x', 'UHUGEINT'), [large, 1n, null]],
    [duckDbArray('x', 'UHUGEINT', 1), [large]],
    [duckDbList('x', 'UHUGEINT[]'), [[large], [1n]]],
    [duckDbMap('x', 'UHUGEINT', { mode: 'object' }), { a: large }],
    [duckDbList('x', 'BIGNUM'), [large ** 2n, -(large ** 2n)]],
  ];
  for (const [column, x] of cases) {
    const t = pgTable('t', { x: column as ReturnType<typeof duckDbList> });
    await connection.run(`create or replace table t (x ${t.x.getSQLType()})`);
    const row = { x: x as unknown[] };
    await db.insert(t).values(row);
    await db.appendRows(t, [row]);
    expect(await db.select().from(t)).toEqual([row, row]);
    expect(await db.$count(t, eq(t.x, row.x))).toBe(2);
  }
});
