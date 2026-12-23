import { sql, type SQL } from 'drizzle-orm';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, createPgDuckConnectionPool } from '../src/index.ts';

const items = pgTable('items', { id: integer('id') });
const ended = /transaction ended/i;

test('a concurrent transaction cannot roll back an earlier append on the same connection', async () => {
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(sql`create table items(id integer)`);
    const append = db.appendRows(items, [{ id: 1 }]);
    const rollback = db.transaction(async (tx) => {
      await tx.insert(items).values({ id: 2 });
      throw new Error('stop');
    });
    await Promise.all([
      expect(append).resolves.toBe(1),
      expect(rollback).rejects.toThrow('stop'),
    ]);
    expect(await db.select().from(items)).toEqual([{ id: 1 }]);
  } finally {
    await db.close();
  }
});

test('returning a lazy root query from a shared transaction executes inside the callback scope', async () => {
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(sql`create table items(id integer)`);
    await db.transaction(() => db.insert(items).values({ id: 1 }));
    expect(await db.select().from(items)).toEqual([{ id: 1 }]);
  } finally {
    await db.close();
  }
});

test('a second BEGIN through the root database cannot silently abort the outer transaction', async () => {
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(sql`create table items(id integer)`);
    await db.transaction(async (tx) => {
      await tx.insert(items).values({ id: 1 });
      await expect(db.transaction(async () => undefined)).rejects.toThrow(
        /tx\.transaction/
      );
    });
    expect(await db.select().from(items)).toEqual([{ id: 1 }]);
  } finally {
    await db.close();
  }
});

for (const pool of [false, { size: 1 }] as const) {
  const mode = pool ? 'one pooled connection' : 'single connection';
  test.each(['commit', 'rollback'])(
    '%s releases the transaction on ' + mode,
    async (outcome) => {
      const db = await drizzle(':memory:', { pool });
      try {
        await db.execute(sql`create table items(id integer)`);
        let check!: () => Promise<void>;
        const first = db.transaction(async (tx) => {
          const prepared = tx.insert(items).values({ id: 2 }).prepare('late');
          const lazy = tx.select().from(items);
          const stream = tx.executeBatches(sql`from items`);
          check = async () => {
            await expect(
              tx.execute(sql`insert into items values (1)`)
            ).rejects.toThrow(ended);
            await expect(prepared.execute()).rejects.toThrow(ended);
            await expect(lazy).rejects.toThrow(ended);
            await expect(tx.executeArrow(sql`from items`)).rejects.toThrow(
              ended
            );
            await expect(tx.appendRows(items, [{ id: 3 }])).rejects.toThrow(
              ended
            );
            await expect(stream.next()).rejects.toThrow(ended);
            await expect(
              tx.executeBatchesRaw(sql`from items`).next()
            ).rejects.toThrow(ended);
            await expect(tx.transaction(async () => 'late')).rejects.toThrow(
              ended
            );
          };
          if (outcome === 'rollback') throw new Error('stop');
        });
        if (outcome === 'commit') await first;
        else await expect(first).rejects.toThrow('stop');

        await db.transaction(async (tx) => {
          await tx.insert(items).values({ id: 4 });
          await check();
          await tx.insert(items).values({ id: 5 });
        });
        expect(await db.select().from(items).orderBy(items.id)).toEqual([
          { id: 4 },
          { id: 5 },
        ]);
      } finally {
        await db.close();
      }
    }
  );
}

test.each(['commit', 'rollback'])(
  'a root stream first consumed inside a transaction closes on %s',
  async (outcome) => {
    const db = await drizzle(':memory:', { pool: false });
    const batches = db.executeBatchesRaw(sql`from range(5000)`, {
      rowsPerChunk: 1,
    });
    try {
      await db.execute(sql`create table items(id integer)`);
      const first = db.transaction(async (tx) => {
        await tx.insert(items).values({ id: 1 });
        expect((await batches.next()).done).toBe(false);
        if (outcome === 'rollback') throw new Error('stop');
      });
      if (outcome === 'commit') await first;
      else await expect(first).rejects.toThrow('stop');
      await expect(batches.next()).rejects.toThrow(ended);
      await db.transaction((tx) => tx.insert(items).values({ id: 2 }));
      expect(await db.select().from(items).orderBy(items.id)).toEqual(
        outcome === 'commit' ? [{ id: 1 }, { id: 2 }] : [{ id: 2 }]
      );
    } finally {
      await batches.return(undefined);
      await db.close();
    }
  }
);

test('a synchronous throw in a nested callback marks the outer transaction for rollback', async () => {
  const db = await drizzle(':memory:');
  try {
    await db.execute(sql`create table items(id integer)`);
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(items).values({ id: 1 });
        await expect(
          tx.transaction(() => {
            throw new Error('inner');
          })
        ).rejects.toThrow('inner');
      })
    ).rejects.toThrow(/rolled back/);
    expect(await db.select().from(items)).toEqual([]);
  } finally {
    await db.close();
  }
});

test('a pg pool discards a client when rollback fails', async () => {
  const releases: unknown[] = [];
  const db = drizzle(
    createPgDuckConnectionPool({
      async connect() {
        return {
          async query(query) {
            const text = typeof query === 'string' ? query : query.text;
            if (text === 'rollback') throw new Error('cannot roll back');
            return { rows: [] };
          },
          release(destroy?: boolean | Error) {
            releases.push(destroy);
          },
        };
      },
    })
  );
  await expect(
    db.transaction(async () => {
      throw new Error('original');
    })
  ).rejects.toThrow('original');
  await db.transaction(async () => undefined);
  expect(releases).toEqual([true, undefined]);
});

test('a pending operation settles before commit and the transaction closes to new work', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending!: Promise<unknown>;
  let late!: () => Promise<unknown>;
  const db = drizzle({
    async query(query) {
      const text = typeof query === 'string' ? query : query.text;
      if (text === 'select 1') await gate;
      calls.push(text);
      return { rows: [] };
    },
  });
  const transaction = db.transaction(async (tx) => {
    pending = tx.executeArrow(sql`select 1`);
    late = async () => tx.execute(sql`select 2`);
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toEqual(['BEGIN TRANSACTION;']);
    await expect(late()).rejects.toThrow(ended);
  } finally {
    release();
    await pending;
    await transaction;
  }
  expect(calls).toEqual(['BEGIN TRANSACTION;', 'select 1', 'commit']);
});

test('statements on one connection overlap, and a transaction waits for earlier ones only', async () => {
  const calls: string[] = [];
  const gates = new Map<string, () => void>();
  const db = drizzle({
    async query(query) {
      const text = typeof query === 'string' ? query : query.text;
      calls.push(text);
      if (text.startsWith('select')) {
        await new Promise<void>((resolve) => gates.set(text, resolve));
      }
      return { rows: [] };
    },
  });
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  // execute() is lazy, so then() starts it.
  const start = (query: SQL) => db.execute(query).then(() => undefined);
  const first = start(sql`select 1`);
  const second = start(sql`select 2`);
  const transaction = db.transaction(async (tx) => {
    await tx.execute(sql`insert 1`);
  });
  const third = start(sql`select 3`);
  await tick();
  expect(calls).toEqual(['select 1', 'select 2']);

  gates.get('select 1')!();
  await tick();
  expect(calls).toEqual(['select 1', 'select 2']);

  gates.get('select 2')!();
  await tick();
  expect(calls).toEqual([
    'select 1',
    'select 2',
    'BEGIN TRANSACTION;',
    'insert 1',
    'commit',
    'select 3',
  ]);
  gates.get('select 3')!();
  await Promise.all([first, second, transaction, third]);
});
