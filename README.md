<div align="center">

# Drizzle DuckDB

### DuckDB dialect for [Drizzle ORM](https://orm.drizzle.team/)

[![npm latest](https://img.shields.io/npm/v/@duckdbfan/drizzle-duckdb/latest?label=latest)](https://www.npmjs.com/package/@duckdbfan/drizzle-duckdb)
[![npm next](https://img.shields.io/npm/v/@duckdbfan/drizzle-duckdb/next?label=next)](https://www.npmjs.com/package/@duckdbfan/drizzle-duckdb?activeTab=versions)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

[Documentation](https://leonardovida.github.io/drizzle-duckdb/) • [Agent guide](https://leonardovida.github.io/drizzle-duckdb/llms.txt) • [Examples](./example) • [Troubleshooting](https://leonardovida.github.io/drizzle-duckdb/reference/troubleshooting)

</div>

<br>

Query [DuckDB](https://duckdb.org/) from TypeScript with [Drizzle ORM](https://orm.drizzle.team/). Tables, filters, joins and results are typed. The same code runs on an in-memory database, a local file, [MotherDuck](https://motherduck.com/), DuckLake, or a Postgres server with [`pg_duckdb`](https://github.com/duckdb/pg_duckdb).

DuckDB is an analytical database that runs inside your process, so there is no server to start.

- **New to DuckDB or Drizzle?** Run the [Quick Start](#quick-start), then pick a [common task](#common-tasks).
- **Coming from Postgres?** Read [what differs](#what-differs-from-postgres) first.
- **Working with a coding agent?** See [For coding agents](#for-coding-agents).

## Installation

This README covers version 3, a release candidate for Drizzle ORM 1.0. Install it with the `next` and `rc` tags:

```bash
npm install @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
# bun add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

| Your Drizzle ORM | Use | Install tag |
| --- | --- | --- |
| 1.0 release candidate | Version 3, this README | `@next` |
| 0.40.1 through 0.45 | [Version 2](https://github.com/leonardovida/drizzle-duckdb/tree/2.x) | `@latest`, the default |

You need Node.js 22 or newer, or Bun, and an ESM project (`"type": "module"`). [Installation](https://leonardovida.github.io/drizzle-duckdb/getting-started/installation) lists the exact peer ranges. [Upgrading to v3](https://leonardovida.github.io/drizzle-duckdb/reference/upgrading-to-v3) covers the move from version 2.

## Quick Start

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';
import { eq, sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';

const users = pgTable('users', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
});

const db = await drizzle(':memory:'); // or './app.duckdb'

try {
  // pgTable() only describes the table. This creates it.
  await db.execute(sql`create table users (id integer primary key, name text not null)`);

  await db.insert(users).values([
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Grace' },
  ]);

  const [user] = await db.select().from(users).where(eq(users.id, 1));
  console.log(user); // { id: 1, name: 'Ada' }
} finally {
  await db.close();
}
```

Save it as `example.ts` and run `npx tsx example.ts` or `bun example.ts`.

Define tables with `drizzle-orm/pg-core` and open the database with this package. Drizzle's own [query documentation](https://orm.drizzle.team/docs/select) applies to the rest.

## Common tasks

| Task | Use |
| --- | --- |
| [Connect](#connect) to a file, MotherDuck or an existing client | `drizzle()` |
| [Create tables](#create-tables) | `migrate()` or raw SQL |
| [Use tables that already exist](#use-an-existing-database) | `duckdb-introspect` |
| [Query Parquet, CSV or JSON files](#query-files) | `readParquet()`, `readCsv()`, `readJson()` |
| [Aggregate](#aggregate) | `olap()`, `sumN()`, `countN()` |
| [Load many rows](#load-many-rows) | `db.appendRows()` |
| [Read a large result](#read-a-large-result) | `db.executeBatches()` |
| [Store lists, structs, maps and JSON](#duckdb-types) | `duckDbList()`, `duckDbStruct()`, `duckDbJson()` |
| [Write atomically](#transactions) | `db.transaction()` |

### Connect

```typescript
const memory = await drizzle(':memory:');
const file = await drizzle('./app.duckdb'); // created if missing
const cloud = await drizzle({
  connection: {
    path: 'md:my_database',
    options: { motherduck_token: process.env.MOTHERDUCK_TOKEN! },
  },
});
```

These forms return a promise and open a pool of 4 connections, because DuckDB runs one query at a time on each. Change it with `pool: { size: 8 }`, or use `pool: false` for one connection. Call `await db.close()` when you are done.

If you already have a client, pass it in. This form is synchronous:

```typescript
import { DuckDBInstance } from '@duckdb/node-api';

const instance = await DuckDBInstance.create('./app.duckdb');
const db = drizzle(await instance.connect());
```

It also takes a pool from `createDuckDBConnectionPool()` or a `pg.Pool` connected to a `pg_duckdb` server. See [Database Connection](https://leonardovida.github.io/drizzle-duckdb/core/connection) for server, serverless and singleton patterns.

### Create tables

Generate SQL with Drizzle Kit 1.0 (`dialect: 'postgresql'`), then apply it:

```typescript
import { migrate } from '@duckdbfan/drizzle-duckdb';

await migrate(db, './drizzle');
```

Concurrent `migrate()` calls apply each migration once. Drizzle Kit writes Postgres SQL, so replace `serial` columns with a sequence. See [Migrations](https://leonardovida.github.io/drizzle-duckdb/features/migrations).

### Use an existing database

Generate the Drizzle schema from the tables you have:

```bash
npx duckdb-introspect --url ./app.duckdb --out ./src/schema.ts
```

See [Introspection](https://leonardovida.github.io/drizzle-duckdb/features/introspection) for MotherDuck, views and the `introspect()` function.

### Query files

DuckDB reads files directly, without an import step:

```typescript
import { readParquet } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';

const rows = await db.execute<{ region: string; orders: number }>(sql`
  select region, count(*)::int as orders
  from ${readParquet('./sales/*.parquet')}
  group by region
`);
```

The path is sent as a parameter, so it can come from a variable. Pass DuckDB's reader options as `readCsv('./sales.csv', { named: { delim: ';' } })`. The [Parquet example](./example/parquet-analytics.ts) shows typed selections and joins over files.

### Aggregate

`sumN`, `avgN` and `countN` return numbers. Name the group keys to get typed rows:

```typescript
import { countN, olap, sumN } from '@duckdbfan/drizzle-duckdb';

const rows = await olap(db)
  .from(sales)
  .groupBy({ region: sales.region })
  .measures({ revenue: sumN(sales.amount), orders: countN() })
  .orderBy(sales.region)
  .run();
// { region: string; revenue: number; orders: number }[]
```

Percentiles, window functions and `anyValue` are in [OLAP Helpers](https://leonardovida.github.io/drizzle-duckdb/api/olap-helpers).

### Load many rows

```typescript
await db.appendRows(events, rows);

// All or nothing
await db.transaction((tx) => tx.appendRows(events, rows));
```

`appendRows()` uses DuckDB's appender and is much faster than `insert()` for large arrays. Use `insert()` when you need `returning()`, `onConflictDoUpdate()` or struct columns. See [Bulk Loading](https://leonardovida.github.io/drizzle-duckdb/reference/performance#bulk-loading).

### Read a large result

A normal query returns every row in one array. `executeBatches()` returns the same typed rows in batches:

```typescript
const query = db.select().from(events).orderBy(events.id);

for await (const rows of db.executeBatches(query, { rowsPerChunk: 10_000 })) {
  await handle(rows);
}
```

`executeBatchesRaw()` yields positional rows for exports, and `executeArrow()` returns columns. See [Performance Tuning](https://leonardovida.github.io/drizzle-duckdb/reference/performance).

### DuckDB types

```typescript
import { duckDbJson, duckDbList, duckDbStruct } from '@duckdbfan/drizzle-duckdb';

const products = pgTable('products', {
  id: integer('id').primaryKey(),
  tags: duckDbList<string>('tags', 'VARCHAR'),
  size: duckDbStruct<{ width: number; height: number }>('size', {
    width: 'INTEGER',
    height: 'INTEGER',
  }),
  details: duckDbJson<{ color: string }>('details'),
});

await db.insert(products).values({
  id: 1,
  tags: ['new', 'sale'],
  size: { width: 10, height: 20 },
  details: { color: 'red' },
});
```

Filter lists with Drizzle's `arrayContains()`, `arrayContained()` and `arrayOverlaps()`. There are also helpers for maps, unions, variants, blobs, intervals and timestamps. See [Column Types](https://leonardovida.github.io/drizzle-duckdb/api/columns).

### Transactions

```typescript
await db.transaction(async (tx) => {
  await tx.insert(orders).values({ id: 1, total: '19.90' });
  await tx.update(stock).set({ left: 4 }).where(eq(stock.productId, 7));
});
```

Use `tx` for every query inside the callback. If a statement fails, let the error leave the callback. See [Transactions](https://leonardovida.github.io/drizzle-duckdb/core/transactions).

## What differs from Postgres

| Postgres habit | With DuckDB |
| --- | --- |
| `json()` and `jsonb()` columns | They throw. Use `duckDbJson()` |
| `serial` columns | Use a sequence with `default nextval('...')`, or set ids yourself |
| Savepoints | There are none. An inner rollback cancels the outer transaction too |
| Catching a failed statement and continuing | DuckDB rolls the whole transaction back |
| `isolationLevel` and other transaction options | They reject. DuckDB has no `SET TRANSACTION` |
| ``sql`count(*)` `` | It returns a `bigint`. Use `countN()` or Drizzle's `count()` |
| Many clients writing one file | One process can write a DuckDB file at a time |

[Limitations](https://leonardovida.github.io/drizzle-duckdb/reference/limitations) has the full list, and [Coming from Postgres](https://leonardovida.github.io/drizzle-duckdb/getting-started/coming-from-postgres) is a porting checklist.

## For coding agents

The package ships a compact guide with rules, API and error fixes. It always matches the installed version:

```
node_modules/@duckdbfan/drizzle-duckdb/docs/llms.txt
```

Add this to your project's `AGENTS.md` or `CLAUDE.md`:

```md
This project uses @duckdbfan/drizzle-duckdb. Before writing database code, read
node_modules/@duckdbfan/drizzle-duckdb/docs/llms.txt.
```

The same guide is [online](https://leonardovida.github.io/drizzle-duckdb/llms.txt). Every documentation page has a **Copy page** button that copies its Markdown. The main functions carry TSDoc with examples, so editors and agents can read them from the type declarations.

## MotherDuck and DuckLake

Everything above works on MotherDuck. The package also has typed helpers for its table functions, such as Dives, Flights, Guides and roles, and for its AI functions:

```typescript
import { mdListDives, mdPromptJev } from '@duckdbfan/drizzle-duckdb';

const dives = await db.execute(sql`select id, title from ${mdListDives({ limit: 10 })}`);

const labels = await db
  .select({ id: reviews.id, topic: mdPromptJev(reviews.body, {
    instructions: 'What is this review about?',
    choice: ['price', 'quality', 'delivery'],
  }) })
  .from(reviews);
```

Attach a DuckLake catalog with the `ducklake` option:

```typescript
const lake = await drizzle(':memory:', {
  ducklake: {
    catalog: './ducklake.duckdb',
    attachOptions: { dataPath: './ducklake-data' },
  },
});
```

See the [MotherDuck](https://leonardovida.github.io/drizzle-duckdb/integrations/motherduck), [DuckLake](https://leonardovida.github.io/drizzle-duckdb/integrations/ducklake), [Next.js](https://leonardovida.github.io/drizzle-duckdb/integrations/nextjs) and [Bun](https://leonardovida.github.io/drizzle-duckdb/integrations/bun) guides.

## Configuration

Pass options as the second argument of `drizzle()`, or next to `connection`.

| Option | Default | Purpose |
| --- | --- | --- |
| `logger` | none | `true` or a Drizzle logger, to print each query |
| `relations` | none | Result of `defineRelations()`, for `db.query` |
| `pool` | 4 connections | `{ size, ... }`, a preset such as `'standard'`, or `false` |
| `decimalMode` | `'number'` | `'string'` keeps every DECIMAL digit in raw and streamed reads |
| `dateParams` | `'timestamp'` | `'timestamptz'` binds a bare `Date` in `` sql`...` `` as an instant |
| `ducklake` | none | Attach a DuckLake catalog on every connection |

See [Configuration](https://leonardovida.github.io/drizzle-duckdb/reference/configuration) for pool tuning and the remaining options.

## Examples

Run them from a clone of this repository after `bun install`:

- [Analytics dashboard](./example/analytics-dashboard.ts): `bun example/analytics-dashboard.ts`
- [Parquet analytics](./example/parquet-analytics.ts): `bun example/parquet-analytics.ts`
- [Local DuckLake](./example/ducklake-local.ts): `bun example/ducklake-local.ts`
- [MotherDuck examples](./example/README.md): read scaling, concurrent writers and one database per tenant

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the guide and [SECURITY.md](./SECURITY.md) to report a vulnerability. The [architecture map](https://leonardovida.github.io/drizzle-duckdb/architecture) explains the source tree.

```bash
bun install
bun run test     # Vitest, not `bun test`
bun run build
```

## License

[Apache-2.0](./LICENSE)
