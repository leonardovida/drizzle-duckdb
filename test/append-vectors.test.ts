import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  pgTable,
  text,
} from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

test('large appends preserve column order, nulls and defaults across a vector fallback', async () => {
  let sequence = 0;
  const readings = pgTable('readings', {
    id: integer('id').$defaultFn(() => sequence++),
    label: text('label'),
    ok: boolean('ok').default(true),
    counter: bigint('counter', { mode: 'bigint' }),
    value: doublePrecision('reading'),
  });
  const db = await drizzle(':memory:');
  try {
    await db.execute(sql`create table readings(
      reading double, ok boolean default true, label varchar, counter bigint, id integer
    )`);
    const rows = Array.from({ length: 5_003 }, (_, i) => ({
      label: i % 3 ? 'row ' + i : null,
      ok: i === 2500 ? undefined : i % 2 !== 0,
      counter: 9_007_199_254_740_993n + BigInt(i),
      value: i / 2,
    }));
    expect(await db.appendRows(readings, rows)).toBe(rows.length);
    expect(sequence).toBe(rows.length);
    const result = await db.select().from(readings).orderBy(readings.id);
    expect(result).toHaveLength(rows.length);
    for (const id of [0, 2047, 2048, 2499, 2500, 2501, 4095, 4096, 5002]) {
      expect(result[id]).toEqual({ ...rows[id], id, ok: rows[id]!.ok ?? true });
    }
  } finally {
    await db.close();
  }
});

test('native casts still reject INTEGER overflow and roll back earlier chunks', async () => {
  const table = pgTable('ints', { id: integer('id') });
  const db = await drizzle(':memory:');
  try {
    await db.execute(sql`create table ints(id integer)`);
    const rows = Array.from({ length: 4300 }, (_, id) => ({ id }));
    rows[4200]!.id = 2 ** 31;
    await expect(
      db.transaction((tx) => tx.appendRows(table, rows))
    ).rejects.toThrow(/range|overflow|conversion/i);
    expect(await db.select().from(table)).toEqual([]);
    rows[4200]!.id = 42.8;
    await db.appendRows(table, rows);
    expect(
      await db.execute(sql`select count(*) as n from ints where id = 43`)
    ).toEqual([{ n: 2n }]);
  } finally {
    await db.close();
  }
});

test('appendRows uses own values and never evaluates extra schema configuration', async () => {
  const db = await drizzle(':memory:');
  const table = pgTable(
    'optional_values',
    {
      id: integer('id'),
      label: text('label').default('untitled'),
    },
    () => {
      throw new Error('schema-only configuration');
    }
  );
  try {
    await db.execute(
      sql`create table optional_values(id integer, label varchar default 'untitled')`
    );
    const row = { id: 1 };
    Object.setPrototypeOf(row, { label: 'inherited' });
    await db.appendRows(table, [row]);
    expect(await db.execute(sql`select label from optional_values`)).toEqual([
      { label: 'untitled' },
    ]);
  } finally {
    await db.close();
  }
});
