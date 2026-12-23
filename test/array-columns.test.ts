import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import {
  arrayContained,
  arrayContains,
  arrayOverlaps,
  defineRelations,
  eq,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  date,
  integer,
  interval,
  numeric,
  pgTable,
  time,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'vitest';
import {
  arrayHasAll,
  arrayHasAny,
  drizzle,
  duckDbTime,
  duckDbTimestamp,
} from '../src/index.ts';

const parents = pgTable('parents', { id: integer('id') });
const items = pgTable('items', {
  id: integer('id'),
  parentId: integer('parent_id'),
  amounts: numeric('amounts', { precision: 20, scale: 4 }).array(),
  counts: numeric('counts', {
    precision: 30,
    scale: 0,
    mode: 'bigint',
  }).array(),
  times: time('times').array(),
  zonedTimes: time('zoned_times', { withTimezone: true }).array(),
  gaps: interval('gaps').array(),
  stamps: timestamp('stamps').array(),
  texts: timestamp('texts', { mode: 'string' }).array(),
  zoned: timestamp('zoned', { withTimezone: true }).array(),
  days: date('days').array(),
  ids: uuid('ids').array(),
});
const relations = defineRelations({ parents, items }, (r) => ({
  parents: {
    items: r.many.items({ from: r.parents.id, to: r.items.parentId }),
  },
}));

const at = new Date('2024-02-03T04:05:06.789Z');
const row = {
  id: 1,
  parentId: 1,
  amounts: ['1234567890123456.7890', null] as string[],
  counts: [10n ** 25n],
  times: ['04:05:06.123456'],
  zonedTimes: ['12:00:00.5-02', '23:59:59+05:30'],
  gaps: ['1 year 2 months 3 days 04:05:06'],
  stamps: [at],
  texts: ['2024-02-03 04:05:06.789123'],
  zoned: [at],
  days: ['2024-02-03'],
  ids: ['6f0b7e0e-0c5d-4f5b-9c0a-0c1d2e3f4a5b'],
};

describe('pg-core array columns', () => {
  let instance: DuckDBInstance;
  let connection: DuckDBConnection;
  let db: ReturnType<typeof connect>;
  const connect = () => drizzle(connection, { relations });

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    // An array literal without its type would be read in the session zone.
    await connection.run("set timezone = 'America/New_York'");
    db = connect();
  });
  afterAll(() => {
    connection.closeSync();
    instance.closeSync();
  });
  beforeEach(async () => {
    await connection.run(`create or replace table parents (id integer);
      insert into parents values (1);
      create or replace table items (
        id integer, parent_id integer, amounts decimal(20, 4)[],
        counts decimal(30, 0)[], times time[], zoned_times timetz[],
        gaps interval[], stamps timestamp[], texts timestamp[],
        zoned timestamptz[], days date[], ids uuid[]
      )`);
  });

  test('items decode like scalar columns on every read path', async () => {
    const [returned] = await db.insert(items).values(row).returning();
    expect(returned).toEqual(row);
    expect(await db.select().from(items)).toEqual([row]);
    const parent = await db.query.parents.findFirst({ with: { items: true } });
    expect(parent!.items).toEqual([row]);
    for await (const batch of db.executeBatches(db.select().from(items))) {
      expect(batch).toEqual([row]);
    }
  });

  test('appendRows() stores what an insert stores', async () => {
    const withoutOffset = { ...row, zoned: undefined };
    await db.appendRows(items, [withoutOffset]);
    expect(await db.select().from(items)).toEqual([{ ...row, zoned: null }]);
  });

  test('appended TIMESTAMPTZ text uses its offset or the session zone', async () => {
    const zoned = pgTable('items', {
      id: integer('id'),
      zoned: timestamp('zoned', { withTimezone: true, mode: 'string' }).array(),
    });
    const values = ['2024-02-03 04:05:06+05', '2024-02-03 04:05:06'];
    await db.appendRows(zoned, [{ id: 1, zoned: values }]);
    await db.insert(zoned).values({ id: 2, zoned: values });
    const [appended, inserted] = await db
      .select()
      .from(zoned)
      .orderBy(zoned.id);
    expect(appended!.zoned).toEqual(inserted!.zoned);
  });

  const columns = [
    ['numeric', items.amounts, row.amounts.slice(0, 1)],
    ['time', items.times, row.times],
    ['interval', items.gaps, row.gaps],
    ['timestamp', items.stamps, row.stamps],
    ['timestamptz', items.zoned, row.zoned],
    ['date', items.days, row.days],
    ['uuid', items.ids, row.ids],
  ] as const;

  test.each(columns)(
    '%s arrays match in predicates',
    async (_, column, value) => {
      await db.insert(items).values(row);
      const matches = async (where: SQL) =>
        (await db.select({ id: items.id }).from(items).where(where)).length;
      const list = value as never;
      expect(await matches(arrayContains(column, list))).toBe(1);
      expect(await matches(arrayOverlaps(column, list))).toBe(1);
      expect(await matches(arrayHasAll(column, value as unknown[]))).toBe(1);
      expect(await matches(arrayHasAny(column, value as unknown[]))).toBe(1);
      if (column !== items.amounts) {
        expect(await matches(arrayContained(column, list))).toBe(1);
        expect(await matches(eq(column, list))).toBe(1);
      }
    }
  );

  test('numeric() without a precision keeps every digit of its predicate', async () => {
    const amounts = pgTable('items', { amounts: numeric('amounts').array() });
    await db.insert(items).values(row);
    const count = (value: string) =>
      db.$count(amounts, arrayHasAll(amounts.amounts, [value]));
    expect(Number(await count('1234567890123456.7890'))).toBe(1);
    expect(Number(await count('1234567890123456.7891'))).toBe(0);
  });

  test('decimals next to a numeric array keep their number', async () => {
    await db.insert(items).values(row);
    const [read] = await db
      .select({
        amounts: items.amounts,
        plain: sql`1.25::decimal(5, 2)`,
        list: sql`[1.25, null]::decimal(5, 2)[]`,
      })
      .from(items);
    expect(read).toEqual({
      amounts: row.amounts,
      plain: 1.25,
      list: [1.25, null],
    });
  });
});

describe('nested values of a relation', () => {
  test('TIMESTAMP_NS, TIME_NS and TIMETZ read as in a flat select', async () => {
    const child = pgTable('child', {
      id: integer('id'),
      at: duckDbTimestamp('at', { duckDbType: 'TIMESTAMP_NS', mode: 'string' }),
      time: duckDbTime('time', { duckDbType: 'TIME_NS' }),
      zoned: duckDbTime('zoned', { withTimezone: true }),
    });
    const schema = { parents, child };
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      const db = drizzle(connection, {
        relations: defineRelations(schema, (r) => ({
          parents: {
            child: r.one.child({ from: r.parents.id, to: r.child.id }),
          },
        })),
      });
      await connection.run(`create table parents as select 1 as id;
        create table child as select 1 as id,
          '2024-02-03 04:05:06.123456789'::timestamp_ns as "at",
          '04:05:06.123456789'::time_ns as "time",
          '12:00:00-02'::timetz as zoned`);
      const expected = {
        id: 1,
        at: '2024-02-03 04:05:06.123456789',
        zoned: '12:00:00-02',
      };
      // @duckdb/node-api 1.4 cannot read a top-level TIME_NS.
      const { id, at, zoned } = child;
      expect(await db.select({ id, at, zoned }).from(child)).toEqual([
        expected,
      ]);
      const parent = await db.query.parents.findFirst({
        with: { child: true },
      });
      expect(parent!.child).toEqual({
        ...expected,
        time: '04:05:06.123456789',
      });
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  });
});
