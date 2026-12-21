---
layout: home
title: Home
nav_exclude: true
---

# Drizzle DuckDB

Type-safe DuckDB access for TypeScript through [Drizzle ORM](https://orm.drizzle.team/). Use DuckDB-native types and SQL with in-memory databases, local files, [MotherDuck](https://motherduck.com/), DuckLake and Postgres servers running [`pg_duckdb`](https://github.com/duckdb/pg_duckdb).

DuckDB is an analytical database that runs inside your process, so there is no server to start.

[Get Started]({{ '/getting-started/' | relative_url }}){: .btn .btn-primary .fs-5 .mb-4 .mb-md-0 .mr-2 }
[View on GitHub](https://github.com/leonardovida/drizzle-duckdb){: .btn .fs-5 .mb-4 .mb-md-0 .mr-2 }

---

## Install

This site documents version 3, a release candidate for Drizzle ORM 1.0. Install it with the `next` and `rc` tags:

```bash
npm install @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

You need Node.js 22 or newer, or Bun. For Drizzle ORM 0.40.1 through 0.45, use [version 2](https://github.com/leonardovida/drizzle-duckdb/tree/2.x), which is the default npm tag. See [Installation]({{ '/getting-started/installation' | relative_url }}) for peer ranges and [Upgrading to v3]({{ '/reference/upgrading-to-v3' | relative_url }}) before changing major versions.

## Quick start

This example creates and closes an in-memory database, so it can be copied into a TypeScript file and run without external services.

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';

const users = pgTable('users', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
});

const db = await drizzle(':memory:');

try {
  await db.execute(sql`
    create table users (
      id integer primary key,
      name text not null
    )
  `);

  await db.insert(users).values([
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Grace' },
  ]);

  console.log(await db.select().from(users));
} finally {
  await db.close();
}
```

## Find your way

| I want to                                 | Read                                                              |
| ----------------------------------------- | ----------------------------------------------------------------- |
| Build a first app step by step            | [Quick Start]({{ '/getting-started/quick-start'                   | relative_url }}) |
| Port an app from Postgres                 | [Coming from Postgres]({{ '/getting-started/coming-from-postgres' | relative_url }}) |
| Connect to a file, MotherDuck or DuckLake | [Database Connection]({{ '/core/connection'                       | relative_url }}) |
| Use tables that already exist             | [Introspection]({{ '/features/introspection'                      | relative_url }}) |
| Create and change tables                  | [Migrations]({{ '/features/migrations'                            | relative_url }}) |
| Store lists, structs, maps and JSON       | [Column Types]({{ '/api/columns'                                  | relative_url }}) |
| Query Parquet, CSV and JSON files         | [Parquet Analytics]({{ '/examples/parquet-analytics'              | relative_url }}) |
| Aggregate and use window functions        | [OLAP Helpers]({{ '/api/olap-helpers'                             | relative_url }}) |
| Load or read millions of rows             | [Performance Tuning]({{ '/reference/performance'                  | relative_url }}) |
| Fix an error                              | [Troubleshooting]({{ '/reference/troubleshooting'                 | relative_url }}) |
| Check what is not supported               | [Limitations]({{ '/reference/limitations'                         | relative_url }}) |

## For coding agents

Give your agent the [agent guide]({{ '/llms.txt' | relative_url }}). It lists the rules, the API and a fix for each common error. The npm package ships the same file for the installed version at `node_modules/@duckdbfan/drizzle-duckdb/docs/llms.txt`.

The **Copy page** button at the top of each page copies its Markdown.

## Examples and source

- [Examples in the repository](https://github.com/leonardovida/drizzle-duckdb/tree/main/example)
- [Example guide](https://github.com/leonardovida/drizzle-duckdb/blob/main/example/README.md)
- [Contributing guide](https://github.com/leonardovida/drizzle-duckdb/blob/main/CONTRIBUTING.md)
- [Security policy](https://github.com/leonardovida/drizzle-duckdb/blob/main/SECURITY.md)
