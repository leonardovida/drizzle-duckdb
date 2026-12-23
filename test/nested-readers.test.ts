import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

let instance: DuckDBInstance;
let connection: DuckDBConnection;

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
});
afterAll(() => {
  connection.closeSync();
  instance.closeSync();
});

const nested = sql`select [
  {'n': 9007199254740993, 'd': 1.250::decimal(10, 3), 'at': timestamp '2024-01-02 03:04:05.006',
   'm': map {'k': 2.5::decimal(4, 2)}, 'tags': ['a', null], 'pair': [1, 2]::integer[2], 'none': null},
  null
] as v, null::struct(a integer) as s, null::integer[] as l`;

const item = (d: unknown, m: unknown) => ({
  n: 9007199254740993n,
  d,
  at: new Date('2024-01-02T03:04:05.006Z'),
  m: [{ key: 'k', value: m }],
  tags: ['a', null],
  pair: [1, 2],
  none: null,
});

test('nested lists and structs read the same through every method', async () => {
  const db = drizzle(connection);
  const expected = { v: [item(1.25, 2.5), null], s: null, l: null };
  expect(await db.execute(nested)).toEqual([expected]);
  for await (const batch of db.executeBatches(nested)) {
    expect(batch).toEqual([expected]);
  }
  expect(await db.executeArrow(nested)).toEqual({
    v: [expected.v],
    s: [null],
    l: [null],
  });
});

test("decimalMode 'string' reaches every nested DECIMAL", async () => {
  const db = drizzle(connection, { decimalMode: 'string' });
  const [row] = await db.execute<{ v: unknown }>(nested);
  expect(row!.v).toEqual([item('1.250', '2.50'), null]);
});

test('a nanosecond column beside a struct does not change its fields', async () => {
  const [row] = await drizzle(connection).execute(
    sql`select timestamp_ns '2024-01-02 03:04:05.123456789' as ns, {'d': date '2024-01-02', 'x': 1} as s`
  );
  expect(row).toEqual({
    ns: '2024-01-02 03:04:05.123456789',
    s: { d: new Date('2024-01-02T00:00:00Z'), x: 1 },
  });
});

test('a struct field named __proto__ is an own property', async () => {
  const [row] = await drizzle(connection).execute<{
    s: Record<string, unknown>;
  }>(sql`select {'a': 1, "__proto__": date '2024-01-02', 'z': 2} as s`);
  expect(Object.entries(row!.s)).toEqual([
    ['a', 1],
    ['__proto__', new Date('2024-01-02T00:00:00Z')],
    ['z', 2],
  ]);
  expect(Object.getPrototypeOf(row!.s)).toBe(Object.prototype);
});
