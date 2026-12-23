import { and, defineRelations, eq, gt, sql } from 'drizzle-orm';
import {
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  test,
} from 'vitest';
import { drizzle, duckDbList, type DuckDBDatabase } from '../src/index.ts';

const events = pgTable('stream_events', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  amount: numeric('amount', { precision: 30, scale: 10 }),
  at: timestamp('at'),
  tags: duckDbList<string>('tags', 'VARCHAR'),
});
const notes = pgTable('stream_notes', {
  id: integer('id').primaryKey(),
  eventId: integer('event_id').notNull(),
});
const relations = defineRelations({ events, notes }, (r) => ({
  events: {
    notes: r.many.notes({ from: r.events.id, to: r.notes.eventId }),
  },
}));

let db: DuckDBDatabase<typeof relations>;

beforeAll(async () => {
  db = await drizzle(':memory:', { relations });
  await db.execute(sql`create table stream_events as
    select i::integer as id, 'e' || i as name,
      (i + 0.1234567891)::decimal(30, 10) as amount,
      timestamp '2024-01-01' + to_days(i::integer) as at, ['t' || i] as tags
    from range(5000) t(i)`);
  await db.execute(
    sql`create table stream_notes as select 1 as id, 3 as event_id`
  );
});
afterAll(() => db.close());

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const batches: T[] = [];
  for await (const batch of stream) batches.push(batch);
  return batches;
}

describe('executeBatches() with a query builder', () => {
  test('streams the same typed rows as awaiting the select', async () => {
    const query = db.select().from(events).orderBy(events.id);
    const stream = db.executeBatches(query, { rowsPerChunk: 1500 });
    expectTypeOf(stream).toEqualTypeOf<
      AsyncGenerator<(typeof events.$inferSelect)[], void, void>
    >();
    const batches = await collect(stream);
    expect(batches.map((batch) => batch.length)).toEqual([
      1500, 1500, 1500, 500,
    ]);
    const rows = batches.flat();
    expect(rows).toEqual(await query);
    expect(rows[1]!.amount).toBe('1.1234567891');
    expect(rows[1]!.at).toBeInstanceOf(Date);
  });

  test('keeps numbers for DECIMAL expressions, as an awaited select does', async () => {
    const query = db
      .select({ id: events.id, doubled: sql`${events.amount} * 2` })
      .from(events)
      .where(and(gt(events.id, 0), eq(events.name, 'e1')));
    const rows = (await collect(db.executeBatches(query))).flat();
    expect(rows).toEqual(await query);
    expect(rows[0]!.doubled).toBeTypeOf('number');

    const exact = await collect(
      db.executeBatches(query, { decimalMode: 'string' })
    );
    expect(exact.flat()[0]!.doubled).toBe('2.2469135782');
  });

  test('maps joined objects, empty results and relational queries', async () => {
    const joined = db
      .select()
      .from(events)
      .leftJoin(notes, eq(notes.eventId, events.id))
      .where(gt(events.id, 4998));
    expect((await collect(db.executeBatches(joined))).flat()).toEqual(
      await joined
    );
    const none = db.select().from(events).where(eq(events.id, -1));
    expect(await collect(db.executeBatches(none))).toEqual([]);

    const related = db.query.events.findMany({
      where: { id: 3 },
      with: { notes: true },
    });
    expect((await collect(db.executeBatches(related))).flat()).toEqual(
      await related
    );
  });

  test('works in a transaction, with builders made on db or tx', async () => {
    await db.transaction(async (tx) => {
      for (const builder of [db, tx]) {
        const query = builder.select({ id: events.id }).from(events).limit(2);
        expect((await collect(tx.executeBatches(query))).flat()).toHaveLength(
          2
        );
      }
    });
  });

  test('names a placeholder without a value', () => {
    const query = db
      .select()
      .from(events)
      .where(eq(events.id, sql.placeholder('id')));
    expect(() => db.executeBatches(query)).toThrow(/placeholder "id"/);
  });
});

test('streaming and columnar reads accept SQL text and builders', async () => {
  expect(await collect(db.executeBatches('select 1 as a'))).toEqual([
    [{ a: 1 }],
  ]);
  expect(await collect(db.executeBatchesRaw('select 1 as a'))).toEqual([
    { columns: ['a'], rows: [[1]] },
  ]);
  expect(await db.executeArrow('select 1 as a')).toEqual({ a: [1] });

  const query = db
    .select({ id: events.id })
    .from(events)
    .where(eq(events.id, 7));
  expect(await collect(db.executeBatchesRaw(query))).toEqual([
    { columns: ['id'], rows: [[7]] },
  ]);
  expect(await db.executeArrow(query)).toEqual({ id: [7] });
});
