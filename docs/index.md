---
layout: home
title: Home
nav_exclude: true
---

# Drizzle DuckDB

Type-safe DuckDB access for TypeScript through [Drizzle ORM](https://orm.drizzle.team/). Use DuckDB-native types and SQL with in-memory databases, local files, [MotherDuck](https://motherduck.com/), DuckLake and Postgres servers running [`pg_duckdb`](https://github.com/duckdb/pg_duckdb).

Coding agents can read the [API guide and examples]({{ '/llms.txt' | relative_url }}) online or open `node_modules/@duckdbfan/drizzle-duckdb/docs/llms.txt` for the installed version.

[Get Started]({{ '/getting-started/' | relative_url }}){: .btn .btn-primary .fs-5 .mb-4 .mb-md-0 .mr-2 }
[View on GitHub](https://github.com/leonardovida/drizzle-duckdb){: .btn .fs-5 .mb-4 .mb-md-0 .mr-2 }
[LLM Context]({{ '/llms.txt' | relative_url }}){: .btn .fs-5 .mb-4 .mb-md-0 }

---

## Choose your Drizzle version

Both release lines are public on npm. The default install selects [stable v2](https://github.com/leonardovida/drizzle-duckdb/tree/2.x) for Drizzle ORM 0.40.1 through 0.45.

```bash
bun add @duckdbfan/drizzle-duckdb drizzle-orm @duckdb/node-api
```

This site documents v3, the public release candidate for Drizzle ORM 1.0. Use the `next` tag for the adapter and `rc` for Drizzle ORM. See [Upgrading to v3]({{ '/reference/upgrading-to-v3' | relative_url }}) before changing major versions.

## Install

Install version 3 with the following command.

```bash
bun add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

The package requires Node.js 22 or newer. Bun is also supported. See [Installation]({{ '/getting-started/installation' | relative_url }}) for peer ranges and package-manager commands.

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

## Performance choices

DuckDB runs one query at a time on each connection. Select the columns you need and choose how to consume the result.

| Workload                             | Start with                          | Notes                                                                                                    |
| ------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Serial work                          | `pool: false`                       | Uses one connection without pool queueing.                                                               |
| Concurrent queries                   | Default pool or `pool: { size: n }` | Increase gradually and inspect `pool.stats()`.                                                           |
| Many rows into a table               | `db.appendRows(table, rows)`        | Uses DuckDB's appender. Use `insert()` for `RETURNING` or `ON CONFLICT`.                                 |
| Large result processed incrementally | `db.executeBatches(query)`          | Handles chunks without materializing the full result. The connection stays occupied until the loop ends. |
| Exporting positional rows            | `db.executeBatchesRaw(query)`       | Yields column names and row arrays, avoiding one object per row.                                         |
| Column-oriented result               | `db.executeArrow(query)`            | Returns column-major data, but the result is materialized.                                               |
| Repeated queries after data changes  | Normal query calls                  | Version 3 prepares each query for one run and does not cache prepared statements.                        |

See [Performance Tuning]({{ '/reference/performance' | relative_url }}) for measurement commands and constraints.

## What is included

- [Connections and pools]({{ '/core/connection' | relative_url }})
- [Schemas and DuckDB types]({{ '/api/columns' | relative_url }})
- [Migrations]({{ '/features/migrations' | relative_url }})
- [Existing database schemas]({{ '/features/introspection' | relative_url }})
- [Analytical SQL helpers]({{ '/api/olap-helpers' | relative_url }})
- [MotherDuck features]({{ '/integrations/motherduck' | relative_url }})
- [Known behavior and gaps]({{ '/reference/limitations' | relative_url }})
- [Architecture and source map]({{ '/architecture' | relative_url }})

DuckDB-specific builders include `duckDbList`, `duckDbArray`, `duckDbStruct`, `duckDbUnion`, `duckDbVariant`, `duckDbMap`, `duckDbJson`, `duckDbBlob`, `duckDbTimestamp`, `duckDbDate` and `duckDbTime`. Postgres `json` and `jsonb` columns are rejected. Use `duckDbJson()` instead.

## Examples and source

- [Examples in the repository](https://github.com/leonardovida/drizzle-duckdb/tree/main/example)
- [Example guide](https://github.com/leonardovida/drizzle-duckdb/blob/main/example/README.md)
- [Contributing guide](https://github.com/leonardovida/drizzle-duckdb/blob/main/CONTRIBUTING.md)
- [Security policy](https://github.com/leonardovida/drizzle-duckdb/blob/main/SECURITY.md)
