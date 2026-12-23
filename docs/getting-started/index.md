---
layout: default
title: Getting Started
nav_order: 1
has_children: true
permalink: /getting-started/
---

# Introduction

Drizzle DuckDB brings [Drizzle ORM](https://orm.drizzle.team/) to [DuckDB](https://duckdb.org/), an in-process analytical database.

{: .warning }

> For the v3 examples below, install `@duckdbfan/drizzle-duckdb@next`, `drizzle-orm@rc` and `@duckdb/node-api`. [The agent guide]({{ '/llms.txt' | relative_url }}) also ships with the package.

## What is Drizzle DuckDB?

This package is a DuckDB dialect adapter for Drizzle ORM. It provides:

- **Type-safe queries**: Full TypeScript inference with Drizzle's query builder
- **DuckDB-native types**: Support for STRUCT, MAP, LIST, JSON, and other DuckDB-specific types
- **Postgres compatibility**: Uses Drizzle's familiar `pg-core` schema definitions
- **Analytical power**: Leverage DuckDB's columnar engine for fast analytics

## When to Use DuckDB

DuckDB excels at:

- **Analytical queries**: Aggregations, window functions, complex joins
- **Large dataset processing**: Columnar storage and vectorized execution
- **Local-first applications**: In-process database, no server required
- **Data transformation**: Read/write Parquet, CSV, JSON directly

DuckDB is less suited for:

- **High-frequency OLTP**: Many small insert/update operations
- **Real-time transactional workloads**: Use Postgres instead

## Quick Example

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';
import { pgTable, integer, text } from 'drizzle-orm/pg-core';

// Define your schema
const users = pgTable('users', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
});

const db = await drizzle(':memory:');
try {
  await db.execute(sql`create table users (
    id integer primary key, name text not null, email text not null
  )`);
  await db
    .insert(users)
    .values({ id: 1, name: 'Ada', email: 'ada@example.com' });
  console.log(await db.select().from(users));
} finally {
  await db.close();
}
```

## Status

{: .warning }

> **Experimental**
>
> This package is experimental. Core query building, migrations, and type inference work well. Some DuckDB-specific types and edge cases are still being refined.

## Next Steps

- [Installation]({{ '/getting-started/installation' | relative_url }}): set up the package
- [Quick Start]({{ '/getting-started/quick-start' | relative_url }}): build your first query
- [Coming from Postgres]({{ '/getting-started/coming-from-postgres' | relative_url }}): migration guide for Drizzle users

## Resources

- [GitHub Repository](https://github.com/leonardovida/drizzle-duckdb)
- [npm Package](https://www.npmjs.com/package/@duckdbfan/drizzle-duckdb)
- [DuckDB Documentation](https://duckdb.org/docs/)
- [Drizzle ORM Documentation](https://orm.drizzle.team/)
