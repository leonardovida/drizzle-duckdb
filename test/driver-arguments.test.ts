import { DuckDBInstance } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

// Plain JavaScript callers and generated code reach these without a type
// error. Each one used to fail later, inside node-api or on the first query.
const untyped = drizzle as unknown as (
  ...args: unknown[]
) => Promise<{ close(): Promise<void>; execute(q: unknown): Promise<unknown> }>;

describe('drizzle() rejects arguments it cannot use', () => {
  test.each([
    ['nothing', []],
    ['null', [null]],
    ['a client that is undefined', [{ client: undefined }]],
    ['a number', [42]],
    ['an array', [[]]],
  ])('%s', (_name, args) => {
    expect(() => untyped(...args)).toThrow(
      /drizzle\(\) needs a path, a config or a client.*await drizzle\(':memory:'\)/
    );
  });

  test('a config without a path rejects and names connection.path', async () => {
    await expect(untyped({ connection: { url: ':memory:' } })).rejects.toThrow(
      'connection.path is undefined'
    );
    await expect(untyped({ connection: undefined })).rejects.toThrow(
      'connection.path is undefined'
    );
  });

  test('a DuckDBInstance names both ways to use it', async () => {
    const instance = await DuckDBInstance.create(':memory:');
    try {
      expect(() => untyped(instance)).toThrow(
        /DuckDBInstance.*await instance\.connect\(\).*createDuckDBConnectionPool\(instance\)/
      );
    } finally {
      instance.closeSync();
    }
  });

  test('an unset instance option is reported by name', async () => {
    await expect(
      untyped({
        connection: {
          path: 'md:my_db',
          options: { motherduck_token: undefined },
        },
      })
    ).rejects.toThrow(
      /option "motherduck_token" is undefined.*environment variable/
    );
  });
});

test('a config object without a prototype still opens a connection', async () => {
  const config = Object.assign(Object.create(null), { connection: ':memory:' });
  const db = await untyped(config);
  try {
    expect(await db.execute(sql`select 1 as a`)).toEqual([{ a: 1 }]);
  } finally {
    await db.close();
  }
});
