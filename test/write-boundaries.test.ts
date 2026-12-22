import { listValue } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { bigint, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, wrapList, wrapMap, wrapStruct } from '../src/index.ts';

const max = (1n << 127n) - 1n;
const min = -(1n << 127n);

test('signed HUGEINT boundaries survive queries and appends, overflow never changes the sign', async () => {
  const db = await drizzle(':memory:', { pool: false });
  const numbers = pgTable('numbers', { n: bigint('n', { mode: 'bigint' }) });
  try {
    await db.execute(sql`create table numbers(n hugeint)`);
    await db.insert(numbers).values({ n: max });
    await db.appendRows(numbers, [{ n: min }]);
    for (const n of [max + 1n, min - 1n]) {
      await expect(db.insert(numbers).values({ n })).rejects.toThrow(/HUGEINT/);
      await expect(
        db.transaction((tx) => tx.appendRows(numbers, [{ n: 1n }, { n }]))
      ).rejects.toThrow(/HUGEINT/);
      for (const value of [
        n,
        [n],
        listValue([n]),
        wrapList([n]),
        wrapMap({ n }),
        wrapStruct({ n }),
      ]) {
        await expect(
          db.execute(sql`select ${sql.param(value)}`)
        ).rejects.toThrow(/HUGEINT/);
      }
      await expect(db.executeArrow(sql`select ${n}`)).rejects.toThrow(
        /HUGEINT/
      );
      await expect(db.executeBatches(sql`select ${n}`).next()).rejects.toThrow(
        /HUGEINT/
      );
    }
    expect(await db.execute(sql`from numbers order by n`)).toEqual([
      { n: min },
      { n: max },
    ]);
  } finally {
    await db.close();
  }
});

test('an unsigned appender accepts all 128 bits and rejects overflow', async () => {
  const db = await drizzle(':memory:', { pool: false });
  const table = pgTable('unsigned_values', {
    n: bigint('n', { mode: 'bigint' }),
  });
  const limit = 1n << 128n;
  try {
    await db.execute(sql`create table unsigned_values(n uhugeint)`);
    const rows = [{ n: 0n }, { n: max + 1n }, { n: limit - 1n }];
    await db.appendRows(table, rows);
    for (const n of [-1n, limit]) {
      await expect(db.appendRows(table, [{ n }])).rejects.toThrow(/UHUGEINT/);
    }
    expect(await db.execute(sql`from unsigned_values order by n`)).toEqual(
      rows
    );
  } finally {
    await db.close();
  }
});

test('bulk inserts use the column default before the update hook and ignore inherited row keys', async () => {
  let generated = 0;
  const records = pgTable('records', {
    id: integer('id'),
    status: text('status')
      .default('new')
      .$onUpdateFn(() => 'updated'),
    note: text('note').$onUpdateFn(() => String(++generated)),
  });
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(
      sql`create table records(id int, status text default 'new', note text)`
    );
    await db.insert(records).values({ id: 1 });
    const inherited = { id: 2 };
    Object.setPrototypeOf(inherited, {
      status: 'inherited',
      note: 'inherited',
    });
    await db.appendRows(records, [
      inherited,
      { id: 3, status: null, note: null },
      { id: 4, status: 'explicit' },
      { id: 5 },
    ]);
    expect(await db.select().from(records).orderBy(records.id)).toEqual([
      { id: 1, status: 'new', note: '1' },
      { id: 2, status: 'new', note: '2' },
      { id: 3, status: null, note: null },
      { id: 4, status: 'explicit', note: '3' },
      { id: 5, status: 'new', note: '4' },
    ]);
    expect(generated).toBe(4);
  } finally {
    await db.close();
  }
});
