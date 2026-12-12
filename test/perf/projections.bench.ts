import { eq, sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, bench } from 'vitest';
import { drizzle, type DuckDBDatabase } from '../../src/index.ts';

const events = pgTable('events', { id: integer('id'), kind: integer('kind') });
const kinds = pgTable('kinds', { id: integer('id'), label: text('label') });
let db: DuckDBDatabase;

beforeAll(async () => {
  db = await drizzle(':memory:', { pool: false });
  await db.execute(sql`
    create table events as select i::int as id, (i%10)::int as kind from range(10000) e(i);
    create table kinds as select i::int as id, 'kind-' || i as label from range(5) k(i)
  `);
});
afterAll(async () => {
  await db.close();
});

bench(
  'build a parameterized projection',
  () => {
    const query = db
      .select({ id: events.id, kind: events.kind })
      .from(events)
      .where(eq(events.id, 123))
      .toSQL();
    if (query.params[0] !== 123) throw new Error('Missing filter');
  },
  { time: 400 }
);

bench(
  'map 10k nullable join rows',
  async () => {
    const rows = await db
      .select({ id: events.id, kind: { id: kinds.id, label: kinds.label } })
      .from(events)
      .leftJoin(kinds, eq(events.kind, kinds.id));
    if (
      rows.length !== 10000 ||
      rows.reduce((n, r) => n + Number(r.kind === null), 0) !== 5000
    ) {
      throw new Error('Wrong outer join shape');
    }
  },
  { time: 700 }
);
