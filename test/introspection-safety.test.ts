import { sql } from 'drizzle-orm';
import { test, expect } from 'vitest';
import { drizzle, introspect } from '../src/index.ts';

test.each([true, false])(
  'catalog filters treat braces as text (strict=%s)',
  async (strict) => {
    const db = await drizzle(':memory:', {
      pool: false,
      rejectStringArrayLiterals: strict,
    });
    try {
      await db.execute(sql`attach ':memory:' as "{7,8}"`);
      await db.execute(sql`create schema "{7,8}"."{1,2}"`);
      await db.execute(sql`create table "{7,8}"."{1,2}".items(id int)`);
      await db.execute(sql`create table "{7,8}".main.other(id int)`);
      const filtered = await introspect(db, {
        database: '{7,8}',
        schemas: ['{1,2}'],
      });
      expect(filtered.files.metaJson).toMatchObject([
        { database: '{7,8}', schema: '{1,2}', name: 'items' },
      ]);
      const all = await introspect(db, { allDatabases: true });
      expect(all.files.metaJson.map((table) => table.name).sort()).toEqual([
        'items',
        'other',
      ]);
    } finally {
      await db.close();
    }
  }
);
