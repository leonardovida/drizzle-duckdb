import { eq, sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle } from '../src/index.ts';

const users = pgTable('users', { id: integer('id') });
const posts = pgTable('posts', {
  userId: integer('user_id'),
  title: text('title'),
});

test('adding a join to an executed select updates its rows and preserves earlier prepared queries', async () => {
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(sql`
      create table users (id integer);
      create table posts (user_id integer, title varchar);
      insert into users values (1), (2);
      insert into posts values (1, 'Hello');
    `);
    const query = db.select().from(users).orderBy(users.id).$dynamic();
    const flat = [{ id: 1 }, { id: 2 }];
    expect(await query).toEqual(flat);
    const prepared = query.prepare('before_join');
    const joined = query.leftJoin(posts, eq(users.id, posts.userId));
    expect(await joined).toEqual([
      { users: { id: 1 }, posts: { userId: 1, title: 'Hello' } },
      { users: { id: 2 }, posts: null },
    ]);
    expect(await prepared.execute()).toEqual(flat);
  } finally {
    await db.close();
  }
});
