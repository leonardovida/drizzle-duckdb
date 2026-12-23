import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { alias, integer, numeric, pgTable, text } from 'drizzle-orm/pg-core';
import { asc, count, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

const cities = pgTable('cities', { id: integer('id'), name: text('name') });
const people = pgTable('people', {
  id: integer('id'),
  cityId: integer('city_id'),
  name: text('name'),
  score: numeric('score', { precision: 10, scale: 2 }),
});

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

  test('column.as() selects the column under its alias', async () => {
    const points = people.score.as('points');
    expect(
      await db
        .select({ id: people.id, points })
        .from(people)
        .orderBy(desc(points))
    ).toEqual([
      { id: 2, points: '100.00' },
      { id: 3, points: '10.00' },
      { id: 1, points: '9.50' },
    ]);
  });

  test('column.as() works in joins, table aliases, subqueries and CTEs', async () => {
    const p = alias(people, 'p');
    const joined = db
      .select({ person: p.name.as('person'), city: cities.name.as('city') })
      .from(p)
      .innerJoin(cities, eq(p.cityId, cities.id));
    const expected = [
      { person: 'Ann', city: 'Paris' },
      { person: 'Bob', city: 'London' },
      { person: null, city: 'London' },
    ];
    expect(await joined.orderBy(p.id)).toEqual(expected);
    const sub = joined.as('sub');
    expect(await db.select().from(sub).where(eq(sub.person, 'Ann'))).toEqual(
      expected.slice(0, 1)
    );
    const cte = db.$with('cte').as(joined);
    expect(
      await db
        .with(cte)
        .select({ city: cte.city })
        .from(cte)
        .where(eq(cte.person, 'Bob'))
    ).toEqual([{ city: 'London' }]);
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
      .select({ name: cities.name, population, best })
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

  test('a joined subquery with nested objects becomes null as a whole', async () => {
    const crew = db
      .select()
      .from(people)
      .innerJoin(cities, eq(people.cityId, cities.id))
      .as('crew');
    const rows = await db
      .select()
      .from(cities)
      .leftJoin(crew, eq(crew.people.cityId, cities.id))
      .where(sql`${cities.id} <> 2`)
      .orderBy(cities.id);
    expect(rows).toEqual([
      {
        cities: { id: 1, name: 'Paris' },
        crew: {
          people: { id: 1, cityId: 1, name: 'Ann', score: '9.50' },
          cities: { id: 1, name: 'Paris' },
        },
      },
      { cities: { id: 3, name: 'Rome' }, crew: null },
    ]);
  });

  test('a joined object stays while any selected value in it is set', async () => {
    const rows = await db
      .select({
        id: cities.id,
        person: { name: people.name, matches: sql<number>`1` },
      })
      .from(cities)
      .leftJoin(people, eq(people.cityId, cities.id))
      .where(eq(cities.id, 3));
    expect(rows).toEqual([{ id: 3, person: { name: null, matches: 1 } }]);
  });
});
