import { version } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { pgTable } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, duckDbTimestamp, introspect } from '../src/index.ts';

const events = pgTable('events', {
  at: duckDbTimestamp('at', { duckDbType: 'TIMESTAMPTZ_NS', mode: 'string' }),
});

test.skipIf(version().startsWith('v1.'))(
  'TIMESTAMPTZ_NS preserves the instant and all nine digits in string mode and generated schemas',
  async () => {
    const db = await drizzle(':memory:', { pool: false });
    try {
      await db.execute(sql`set TimeZone = 'America/New_York'`);
      await db.execute(sql`create table events ("at" TIMESTAMPTZ_NS)`);
      await db
        .insert(events)
        .values([
          { at: '1970-01-01 01:59:59.999999999+02' },
          { at: '2026-03-01 12:00:00.123456789' },
          { at: 'infinity' },
          { at: null },
        ]);
      expect(await db.select().from(events).orderBy(events.at)).toEqual([
        { at: '1969-12-31 23:59:59.999999999+00' },
        { at: '2026-03-01 12:00:00.123456789+00' },
        { at: 'infinity' },
        { at: null },
      ]);
      const query = sql`select "at" as instant, 42::bigint as n from events order by "at"`;
      const raw = await db.execute(query);
      expect(raw[0]?.instant).toMatch(/\.999999999[+-]/);
      expect(raw[1]?.instant).toMatch(/\.123456789[+-]/);
      expect(raw[2]?.instant).toBe('infinity');
      expect(raw[3]?.instant).toBeNull();
      const streamed = [];
      for await (const batch of db.executeBatches(query, { rowsPerChunk: 3 })) {
        streamed.push(...batch);
      }
      expect(streamed).toEqual(raw);
      expect(await db.executeArrow(query)).toEqual({
        instant: raw.map((row) => row.instant),
        n: [42n, 42n, 42n, 42n],
      });
      const { files } = await introspect(db);
      expect(files.schemaTs).toContain(
        'duckDbTimestamp("at", { duckDbType: "TIMESTAMPTZ_NS", mode: "string" })'
      );
    } finally {
      await db.close();
    }
  }
);
