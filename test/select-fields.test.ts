import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { integer, numeric, pgTable, text } from 'drizzle-orm/pg-core';
import { asc, count, desc, eq, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

const cities = pgTable('cities', { id: integer('id'), name: text('name') });
const people = pgTable('people', {
  id: integer('id'),
  cityId: integer('city_id'),
  name: text('name'),
  score: numeric('score', { precision: 10, scale: 2 }),
});

// drizzle-orm before 0.45 has no type for a subquery as a selected field.
const scalar = <T>(subquery: unknown) => subquery as SQL.Aliased<T>;

describe('selected fields', () => {
  let instance: DuckDBInstance;
  let connection: DuckDBConnection;
  let db: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    db = drizzle(connection);
    await connection.run(`create table cities (id integer, name varchar);
      create table people (id integer, city_id integer, name varchar, score decimal(10, 2));
      insert into cities values (1, 'Paris'), (2, 'London'), (3, 'Rome');
      insert into people values (1, 1, 'Ann', 9.5), (2, 2, 'Bob', 100), (3, 2, null, 10)`);
  });
  afterAll(() => {
    connection.closeSync();
    instance.closeSync();
  });

  test('a scalar subquery can be a selected field', async () => {
    const population = db
      .select({ value: count().as('value') })
      .from(people)
      .where(eq(people.cityId, cities.id))
      .as('population');
    const best = db
      .select({ score: people.score })
      .from(people)
      .where(eq(people.cityId, cities.id))
      .orderBy(desc(people.score))
      .limit(1)
      .as('best');
    const query = db
      .select({
        name: cities.name,
        population: scalar<number>(population),
        best: scalar<string>(best),
      })
      .from(cities);
    const expected = [
      { name: 'Paris', population: 1, best: '9.50' },
      { name: 'London', population: 2, best: '100.00' },
      { name: 'Rome', population: 0, best: null },
    ];
    expect(await query.orderBy(asc(cities.id))).toEqual(expected);

    const nested = query.as('nested');
    expect(
      await db.select().from(nested).where(eq(nested.name, 'London'))
    ).toEqual([expected[1]]);
  });
});
