import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { desc, eq, exists, sql, type SQL } from 'drizzle-orm';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

const parents = pgTable('parents', { id: integer('id') });
const children = pgTable('children', {
  id: integer('id'),
  parentId: integer('parent_id'),
});

// drizzle-orm before 0.45 has no type for a subquery as a selected field.
const scalar = <T>(subquery: unknown) => subquery as SQL.Aliased<T>;

// DuckDB rejects a bound LIMIT or OFFSET in a correlated subquery.
describe('limits in correlated subqueries', () => {
  let instance: DuckDBInstance;
  let connection: DuckDBConnection;
  let db: ReturnType<typeof drizzle>;
  const latest = (limit: Parameters<typeof build>[0] = 1) => build(limit);
  const build = (limit: number | ReturnType<typeof sql.placeholder>) =>
    db
      .select({ id: children.id })
      .from(children)
      .where(eq(children.parentId, parents.id))
      .orderBy(desc(children.id))
      .limit(limit);

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    db = drizzle(connection);
    await connection.run(`create table parents as select unnest([1, 2]) as id;
      create table children as select unnest([1, 2, 3]) as id, 1 as parent_id`);
  });
  afterAll(() => {
    connection.closeSync();
    instance.closeSync();
  });

  test('scalar fields, filters and lateral joins', async () => {
    expect(
      await db
        .select({
          id: parents.id,
          latest: scalar<number>(latest().as('latest')),
        })
        .from(parents)
        .orderBy(parents.id)
    ).toEqual([
      { id: 1, latest: 3 },
      { id: 2, latest: null },
    ]);
    expect(await db.select().from(parents).where(exists(latest()))).toEqual([
      { id: 1 },
    ]);
    // drizzle-orm 0.40 has no lateral joins.
    const top = latest(2).as('top');
    const joined = db
      .select({ parent: parents.id, child: top.id })
      .from(parents) as unknown as {
      leftJoinLateral?: (source: unknown, on: SQL) => typeof ordered;
    };
    const ordered = db
      .select({ parent: parents.id, child: parents.id })
      .from(parents);
    if (!joined.leftJoinLateral) return;
    expect(
      await joined
        .leftJoinLateral(top, sql`true`)
        .orderBy(parents.id, desc(top.id))
    ).toEqual([
      { parent: 1, child: 3 },
      { parent: 1, child: 2 },
      { parent: 2, child: null },
    ]);
  });

  test('offsets, set operations and placeholders', async () => {
    const second = latest().offset(1).as('second');
    expect(
      await db
        .select({ second: scalar<number>(second) })
        .from(parents)
        .where(eq(parents.id, 1))
    ).toEqual([{ second: 2 }]);

    // DuckDB 1.5.0 returns null when both sides have their own limit.
    const ofParent = () =>
      db
        .select({ id: children.id })
        .from(children)
        .where(eq(children.parentId, parents.id));
    const either = ofParent()
      .unionAll(ofParent())
      .orderBy(desc(children.id))
      .limit(1)
      .as('either');
    expect(
      await db
        .select({ either: scalar<number>(either) })
        .from(parents)
        .where(eq(parents.id, 1))
    ).toEqual([{ either: 3 }]);

    const prepared = db
      .select({ id: parents.id })
      .from(parents)
      .where(exists(latest(sql.placeholder('count'))))
      .prepare('q');
    expect(await prepared.execute({ count: 1 })).toEqual([{ id: 1 }]);
    expect(await prepared.execute({ count: 0 })).toEqual([]);
    await expect(prepared.execute({ count: '1; drop' })).rejects.toThrow(
      /non-negative integer/
    );
  });

  test('the outermost query keeps bound limits', () => {
    const query = latest(5);
    const { sql: text, params } = query.toSQL();
    expect(text).toMatch(/limit \$1$/);
    expect(params).toEqual([5]);
    // Rendering it inside another query does not change it.
    db.select().from(parents).where(exists(query)).toSQL();
    expect(query.toSQL()).toEqual({ sql: text, params });
  });
});
