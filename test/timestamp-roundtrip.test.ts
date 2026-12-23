import { sql } from 'drizzle-orm';
import { pgTable } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, duckDbTimestamp } from '../src/index.ts';

for (const bindMode of ['bind', 'literal'] as const) {
  const events = pgTable('events', {
    plain: duckDbTimestamp('plain', { mode: 'string', bindMode }),
    zoned: duckDbTimestamp('zoned', {
      mode: 'string',
      bindMode,
      withTimezone: true,
    }),
  });
  const dateInputs = pgTable('events', {
    plain: duckDbTimestamp('plain', { bindMode }),
    zoned: duckDbTimestamp('zoned', { bindMode, withTimezone: true }),
  });

  test(`${bindMode} round-trips DuckDB timestamp text, eras, offsets and infinities`, async () => {
    const db = await drizzle(':memory:', { pool: false });
    try {
      await db.execute(sql`set TimeZone = 'America/New_York'`);
      await db.execute(
        sql`create table events(plain timestamp, zoned timestamptz)`
      );
      for (const [input, expected] of [
        [new Date('+010000-01-01T22:23:24.125Z'), '10000-01-01 22:23:24.125'],
        [new Date('-000043-03-15T00:00:00.000Z'), '0044-03-15 (BC) 00:00:00'],
        ['10000-01-01 02:03:04.56789', '10000-01-01 02:03:04.56789'],
        ['0044-03-15 (BC) 00:01:02.03', '0044-03-15 (BC) 00:01:02.03'],
        ['0001-01-01 00:01:02.123456+01', '0001-12-31 (BC) 23:01:02.123456'],
        ['9999-12-31 23:30:00-01', '10000-01-01 00:30:00'],
        ['2000-02-29 12:34:56.000009', '2000-02-29 12:34:56.000009'],
        ['1969-12-31 23:59:59.999999', '1969-12-31 23:59:59.999999'],
        ['infinity', 'infinity'],
        ['-infinity', '-infinity'],
      ] as const) {
        const [row] = await db
          .insert(dateInputs)
          .values({ plain: input, zoned: input })
          .returning({ plain: events.plain, zoned: events.zoned });
        expect(row).toEqual({
          plain: expected,
          zoned: expected.includes('infinity') ? expected : expected + '+00',
        });
        expect(await db.insert(events).values(row!).returning()).toEqual([row]);
      }
    } finally {
      await db.close();
    }
  });

  test(`${bindMode} rejects impossible calendar dates instead of normalizing writes`, async () => {
    const db = await drizzle(':memory:', { pool: false });
    try {
      await db.execute(
        sql`create table events(plain timestamp, zoned timestamptz)`
      );
      for (const bad of [
        '2024-02-30',
        '1900-02-29 13:15:00+0530',
        '2025-04-31T23:15:00-07',
      ]) {
        await expect(
          db.insert(events).values({ plain: bad })
        ).rejects.toThrow();
        await expect(
          db.insert(events).values({ zoned: bad })
        ).rejects.toThrow();
      }
      expect(await db.select().from(events)).toEqual([]);
    } finally {
      await db.close();
    }
  });
}
