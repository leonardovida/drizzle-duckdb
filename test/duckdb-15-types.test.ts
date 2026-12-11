import { createRequire } from 'node:module';
import { DuckDBInstance, version } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import {
  drizzle,
  duckDbVariant,
  introspect,
  type DuckDBDatabase,
} from '../src/index.ts';

// @duckdb/node-api releases from 1.5.0-r.1 through 1.5.3-r.1 cannot read
// VARIANT result columns (type id 0 before 1.5.3, unhandled id 41 in
// 1.5.3-r.1). The library then throws its unsupported column error, which is
// the expected behavior on those releases. Materialization works from
// 1.5.3-r.2. DuckDB 1.4.x rejects the VARIANT column type, which the test
// handles below.
const nodeApiVersion = (
  createRequire(import.meta.url)('@duckdb/node-api/package.json') as {
    version: string;
  }
).version;
const nodeApiKey = nodeApiVersion
  .split(/[.-]r?\.?/)
  .map((part) => part.padStart(4, '0'))
  .join('.');
const testVariant = test.skipIf(
  nodeApiKey >= '0001.0005.0000.0001' && nodeApiKey < '0001.0005.0003.0002'
);

const events = pgTable('variant_events', {
  id: integer('id'),
  payload: duckDbVariant('payload'),
});

test.skipIf(nodeApiKey < '0001.0005.0003.0002')(
  'VARIANT columns retain heterogeneous values and introspect without falling back to text',
  async () => {
    await db.execute(
      sql`create table variant_events (id integer, payload variant)`
    );
    const values = [
      { 'a"b': [1, 'two', true, null, { value: 9007199254740993n }] },
      ['{1,2}', 'null', 1.25, 4294967296, [], {}],
      "O'Brien",
      new Date('2025-01-02T03:04:05.678Z'),
      new Uint8Array([0, 1, 255]),
      false,
      null,
    ];
    const rows = values.map((payload, id) => ({ id, payload }));
    await db.insert(events).values(rows);
    expect(await db.select().from(events).orderBy(events.id)).toEqual(rows);
    await db
      .update(events)
      .set({ payload: { count: 7n } })
      .where(sql`id = 1`);
    const [updated] = await db
      .select()
      .from(events)
      .where(sql`id = 1`);
    expect(updated?.payload).toEqual({ count: 7n });
    const insert = db
      .insert(events)
      .values({
        id: sql.placeholder('id'),
        payload: sql.placeholder('payload'),
      })
      .returning({ id: events.id, payload: events.payload, marker: sql`'$2'` })
      .prepare('variant_insert');
    for (const [id, payload] of [
      [20, ['{1,2}', 9n]],
      [21, { $1: "it's $2" }],
    ] as const) {
      expect(await insert.execute({ id, payload })).toEqual([
        { id, payload, marker: '$2' },
      ]);
    }
    const [infinite] = await db.execute(
      sql`select timestamp 'infinity'::variant as v`
    );
    expect(infinite?.v).toBe('infinity');
    const { files } = await introspect(db);
    expect(files.schemaTs).toContain('duckDbVariant("payload")');
    expect(() =>
      db
        .insert(events)
        .values({ id: 8, payload: { 'bad\0key': 1 } })
        .toSQL()
    ).toThrow(/NUL/);
    expect(() =>
      db
        .insert(events)
        .values({ id: 9, payload: [undefined] })
        .toSQL()
    ).toThrow(/Unsupported VARIANT/);
    expect(() =>
      db
        .insert(events)
        .values({ id: 10, payload: [{ ['__proto__']: 'data' }] })
        .toSQL()
    ).toThrow(/__proto__/);
  }
);

test.skipIf(!version().startsWith('v2.'))(
  'DuckDB 2.0 row triggers see builder inserts and roll back with their transaction',
  async () => {
    const source = pgTable('trigger_source', { id: integer('id') });
    await db.execute(sql`create table trigger_source (id integer)`);
    await db.execute(sql`create table trigger_history (id integer)`);
    await db.execute(sql`create trigger record_insert after insert on trigger_source
      for each row insert into trigger_history values (new.id)`);
    await db.insert(source).values([{ id: 1 }, { id: 2 }]);
    await db.appendRows(
      source,
      Array.from({ length: 2050 }, (_, i) => ({ id: i + 3 }))
    );
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(source).values({ id: 9999 });
        throw new Error('cancel insert');
      })
    ).rejects.toThrow('cancel insert');
    expect(
      await db.execute(
        sql`select count(distinct id) as n, min(id) as first_id, max(id) as last_id from trigger_history`
      )
    ).toEqual([{ n: 2052n, first_id: 1, last_id: 2052 }]);
  }
);

let instance: DuckDBInstance;
let connection: DuckDBConnection;
let db: DuckDBDatabase;

beforeAll(async () => {
  instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
  db = drizzle(connection);
});

afterAll(() => {
  connection?.closeSync();
  instance?.closeSync?.();
});

testVariant('VARIANT columns materialize with node-api 1.5.x', async () => {
  try {
    await db.execute(
      sql`create table duckdb_variant_test (id integer, data variant)`
    );
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/variant|syntax error|type/i);
    return;
  }

  await db.execute(sql`
    insert into duckdb_variant_test values
      (1, 42::variant),
      (2, {'name': 'Alice'}::variant)
  `);

  const variantRows = await db.execute(
    sql`select data from duckdb_variant_test order by id`
  );
  expect(variantRows).toEqual([{ data: 42 }, { data: { name: 'Alice' } }]);

  const rows = await db.execute(
    sql`select cast(data as varchar) as data_text from duckdb_variant_test order by id`
  );

  expect(rows[0]).toEqual({ data_text: '42' });
  expect(rows[1]?.data_text).toContain('Alice');
});
