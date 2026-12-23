import { DuckDBInstance } from '@duckdb/node-api';
import { pgTable } from 'drizzle-orm/pg-core';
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
    });
    await connection.run(`set timezone = 'Asia/Tokyo';
      create table events (created timestamp, zoned timestamptz,
        tags varchar[], nested integer[][], counts map(varchar, integer),
        body blob, data json)`);
    const at = new Date('2024-02-03T04:05:06.789Z');
    const insert = db.insert(events).values({
      created: at,
      zoned: at,
      tags: ["a'b", 'c\\d, "e"', null, '', 'NULL'],
      nested: [[1, 2], []],
      counts: { "it's": 1, 'a=b, c': 2 },
      body: Buffer.from([0, 39, 92, 65]),
      data: { a: "it's", b: [1, null] },
    });
    await insert;
    await db.execute(insert.getSQL().inlineParams());
    const [bound, inlined] = await db.select().from(events);
    expect(bound!.created).toEqual(at);
    expect(inlined).toEqual(bound);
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
