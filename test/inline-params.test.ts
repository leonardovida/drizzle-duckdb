import { DuckDBInstance } from '@duckdb/node-api';
import {
  bytea,
  doublePrecision,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { afterEach, expect, test, vi } from 'vitest';
import {
  drizzle,
  duckDbBlob,
  duckDbJson,
  duckDbList,
  duckDbMap,
  duckDbTimestamp,
} from '../src/index.ts';

afterEach(() => vi.resetModules());

test('inlined params store what bound params store', async () => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    const db = drizzle(connection);
    const events = pgTable('events', {
      created: duckDbTimestamp('created', { bindMode: 'bind' }),
      zoned: duckDbTimestamp('zoned', { withTimezone: true, bindMode: 'bind' }),
      tags: duckDbList<string | null>('tags', 'VARCHAR'),
      nested: duckDbList<number[]>('nested', 'INTEGER[]'),
      counts: duckDbMap<Record<string, number>>('counts', 'INTEGER'),
      body: duckDbBlob('body'),
      data: duckDbJson('data'),
      times: duckDbList<bigint[] | null>('times', 'TIME[]'),
      starts: duckDbMap<Record<string, bigint | null>>('starts', 'TIME'),
      zero: duckDbList<number>('zero', 'DOUBLE'),
      raw: text('raw'),
    });
    await connection.run(`set timezone = 'Asia/Tokyo';
      create table events (created timestamp, zoned timestamptz,
        tags varchar[], nested integer[][], counts map(varchar, integer),
        body blob, data json, times time[][], starts map(varchar, time),
        zero double[], raw varchar)`);
    const at = new Date('2024-02-03T04:05:06.789Z');
    const insert = db.insert(events).values({
      created: at,
      zoned: at,
      tags: ["a'b", 'c\\d, "e"', null, '', 'NULL'],
      nested: [[1, 2], []],
      counts: { "it's": 1, 'a=b, c': 2 },
      body: Buffer.from([0, 39, 92, 65]),
      data: { a: "it's", b: [1, null] },
      times: [[36_000_000_001n], null],
      starts: { a: 1n, b: null },
      zero: [-0, 0.5],
      raw: "nul \0 it's",
    });
    await insert;
    await db.execute(insert.getSQL().inlineParams());
    const [bound, inlined] = await db.select().from(events);
    expect(bound!.created).toEqual(at);
    expect(inlined).toEqual(bound);
    expect(bound!.raw).toBe("nul \0 it's");
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});

test('inlined pg-core arrays, bytes and infinite numbers match bound ones', async () => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    const db = drizzle(connection);
    const mood = pgEnum('mood', ['sad', "o'k"]);
    const items = pgTable('items', {
      moods: mood('moods').array(),
      names: text('names').array(),
      none: integer('none').array(),
      times: timestamp('times').array(),
      body: bytea('body'),
      bodies: bytea('bodies').array(),
      high: doublePrecision('high'),
      odd: doublePrecision('odd'),
    });
    await connection.run(`create type mood as enum ('sad', 'o''k');
      create table items (moods mood[], names varchar[], none integer[],
        times timestamp[], body blob, bodies blob[], high double, odd double)`);
    const row = {
      moods: ["o'k" as const, 'sad' as const],
      names: ["x,'y", '', 'NULL', '[a]'],
      none: [],
      times: [new Date('2024-02-03T04:05:06.789Z')],
      body: Buffer.from([0, 255, 39, 65]),
      bodies: [Buffer.from([1, 92, 200])],
      high: -Infinity,
      odd: NaN,
    };
    const insert = db.insert(items).values(row);
    await insert;
    await db.execute(insert.getSQL().inlineParams());
    expect(await db.select().from(items)).toEqual([row, row]);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});

// The package ships /helpers as its own bundle, so a schema that imports it
// uses a second copy of the column modules.
test('columns from /helpers keep the microseconds the client reads', async () => {
  vi.resetModules();
  const helpers = await import('../src/helpers.ts');
  expect(helpers.duckDbTimestamp).not.toBe(duckDbTimestamp);
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    const events = pgTable('events', {
      at: helpers.duckDbTimestamp('at', { mode: 'string' }),
    });
    await connection.run(
      `create table events as select timestamp '2024-01-02 03:04:05.123456' as "at"`
    );
    expect(await drizzle(connection).select().from(events)).toEqual([
      { at: '2024-01-02 03:04:05.123456' },
    ]);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});
