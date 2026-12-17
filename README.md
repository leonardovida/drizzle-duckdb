<div align="center">

# Drizzle DuckDB

### DuckDB dialect for [Drizzle ORM](https://orm.drizzle.team/)

[![npm latest](https://img.shields.io/npm/v/@duckdbfan/drizzle-duckdb/latest?label=latest)](https://www.npmjs.com/package/@duckdbfan/drizzle-duckdb)
[![npm next](https://img.shields.io/npm/v/@duckdbfan/drizzle-duckdb/next?label=next)](https://www.npmjs.com/package/@duckdbfan/drizzle-duckdb?activeTab=versions)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

[Documentation](https://leonardovida.github.io/drizzle-duckdb/) • [Agent context](https://leonardovida.github.io/drizzle-duckdb/llms.txt) • [Examples](./example) • [Contributing](#contributing)

</div>

<br>

**Drizzle DuckDB** brings [Drizzle ORM](https://orm.drizzle.team/) to [DuckDB](https://duckdb.org/), the in-process analytical database. It provides Drizzle's type-safe query builder, migrations and TypeScript inference for in-memory databases, local files, [MotherDuck](https://motherduck.com/) and Postgres servers running [`pg_duckdb`](https://github.com/duckdb/pg_duckdb).

**Using a coding agent?** Give it the [API guide and runnable example](https://leonardovida.github.io/drizzle-duckdb/llms.txt). To use the version installed in your project, run `node -p "require.resolve('@duckdbfan/drizzle-duckdb/llms.txt')"`. The file ships at `node_modules/@duckdbfan/drizzle-duckdb/docs/llms.txt`.

**Both release lines are public on npm.** Choose the one that matches your Drizzle ORM version.

| Drizzle ORM | Drizzle DuckDB | Install |
| --- | --- | --- |
| Stable 0.40.1 through 0.45 | [v2, `latest`](https://github.com/leonardovida/drizzle-duckdb/tree/2.x) | `bun add @duckdbfan/drizzle-duckdb drizzle-orm @duckdb/node-api` |
| 1.0 release candidate | [v3, `next`](https://leonardovida.github.io/drizzle-duckdb/reference/upgrading-to-v3) | `bun add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api` |

This README covers v3. A plain install selects v2. See [Upgrading to v3](https://leonardovida.github.io/drizzle-duckdb/reference/upgrading-to-v3) before changing major versions.

Every docs page has a **Markdown (raw)** button with LLM-friendly source.

## Installation

```bash
bun add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
# npm install @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

| Requirement        | Supported versions                                                                  |
| ------------------ | ----------------------------------------------------------------------------------- |
| `drizzle-orm`      | 1.0.0-rc.5 through 1.0.0-rc.99, or stable 1.x. npm snapshot builds do not match |
| `@duckdb/node-api` | 1.4.4 to below 1.6.0, or 2.0.1 to below 2.1.0, including `-r.N` builds such as `2.0.1-r.1` |
| Runtime            | Node.js 22 or newer, or Bun                                                         |

## Quick Start

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';

const users = pgTable('users', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
});

const db = await drizzle(':memory:');

try {
  await db.execute(sql`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL
    )
  `);

  await db.insert(users).values([
    { id: 1, name: 'Alice', email: 'alice@example.com' },
    { id: 2, name: 'Bob', email: 'bob@example.com' },
  ]);

  const allUsers = await db.select().from(users);
  console.log(allUsers);
} finally {
  await db.close();
}
```

Run with `bun example.ts` or `npx tsx example.ts` in an ESM project. A `pgTable` definition describes the types. Create the actual table with SQL or a [migration](#migrations). For an existing file, [generate a schema](#schema-introspection) first.

## Connecting

Pass a path and the driver creates a connection pool for you. `await db.close()` closes it.

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';

// Local file (created if missing)
const local = await drizzle('./my-database.duckdb');

// MotherDuck, with a token supplied by your environment
const token = process.env.MOTHERDUCK_TOKEN;
if (!token) throw new Error('Set MOTHERDUCK_TOKEN to connect to MotherDuck');
const cloud = await drizzle({
  connection: {
    path: 'md:my_database',
    options: { motherduck_token: token },
  },
});

// DuckLake catalog
const lake = await drizzle(':memory:', {
  ducklake: {
    catalog: './ducklake.duckdb',
    attachOptions: { dataPath: './ducklake-data' },
  },
});
```

Calls with the same file path share one DuckDB instance in a process, so they see each other's writes. `:memory:` is never shared.

You can also pass your own connection, pool or `pg_duckdb` client. These calls are synchronous:

```typescript
import { DuckDBInstance } from '@duckdb/node-api';
import pg from 'pg';

// Existing DuckDB connection
const instance = await DuckDBInstance.create(':memory:');
const embedded = drizzle(await instance.connect());

// Postgres server with pg_duckdb. A pg.Client works too.
const postgres = drizzle(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
```

A `pg.Pool` is wrapped with `createPgDuckConnectionPool()`, so each transaction runs on one pooled client and `await db.close()` ends the pool.

See [Database Connection](https://leonardovida.github.io/drizzle-duckdb/core/connection) for singleton and serverless patterns.

## Connection Pooling

DuckDB runs one query per connection, so the path forms above create a pool (default size 4).

- Set the size or a MotherDuck preset: `pool: { size: 8 }`, `pool: 'jumbo'` or `pool: 'giga'`.
- Tune recycling: `pool: { size: 8, idleTimeoutMs: 60_000, maxLifetimeMs: 10 * 60_000 }`.
- Disable pooling: `pool: false`.
- Transactions pin one pooled connection for their whole lifetime.
- `pool` is ignored when you pass a connection or pool instance.

Create the pool yourself when you need the `setup` hook or want to share it between `drizzle()` instances:

```typescript
import { DuckDBInstance } from '@duckdb/node-api';
import { createDuckDBConnectionPool, drizzle } from '@duckdbfan/drizzle-duckdb';

const token = process.env.MOTHERDUCK_TOKEN;
if (!token) throw new Error('Set MOTHERDUCK_TOKEN to connect to MotherDuck');
const instance = await DuckDBInstance.create('md:', {
  motherduck_token: token,
});
const pool = createDuckDBConnectionPool(instance, {
  size: 8,
  acquireTimeout: 20_000,
  maxWaitingRequests: 200,
  maxLifetimeMs: 10 * 60_000,
  idleTimeoutMs: 60_000,
});
const db = drizzle(pool);
try {
  console.log(pool.stats()); // Leases, queue depth, waits, recycling and timeouts
} finally {
  await db.close();
  instance.closeSync();
}
```

`acquireTimeout` limits time in the pool queue. Connection creation and setup run after that wait and have no deadline from this option. Check `pool.stats()` before increasing pool size, since more connections can compete with DuckDB's own query threads.

## Performance choices

Choose the narrowest API that matches the workload. DuckDB runs one query at a time on each connection, and the default result path materializes rows in memory.

| Workload | Start with | Notes |
| --- | --- | --- |
| One connection or serial work | `pool: false` | Avoids pool queueing when calls are already serialized. |
| Concurrent queries | Default pool or `pool: { size: n }` | Increase gradually and inspect queue times with `pool.stats()`. |
| Many rows into a DuckDB table | `db.appendRows(table, rows)` | Uses DuckDB's appender. Use `insert()` when you need `RETURNING` or `ON CONFLICT`. |
| Large result processed incrementally | `db.executeBatches(query)` | Processes chunks without materializing the full result. The connection stays occupied until the loop ends. |
| Exporting or processing arrays | `db.executeBatchesRaw(query)` | Each batch has `columns` and positional `rows`. This avoids creating an object per row. |
| Column-oriented result | `db.executeArrow(query)` | Returns column-major data, but the result is still materialized. |
| Repeated queries after data changes | Normal `execute()` or query-builder calls | Queries are prepared for one run. Version 3 does not cache prepared statements. |

For example, scan a Parquet file in bounded batches without importing it into a table. Pass the file name as a bound value.

```typescript
import { drizzle, motherDuckReadParquet } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';

const db = await drizzle(':memory:', { pool: false });
try {
  const source = motherDuckReadParquet('./events.parquet');
  const query = sql`select * from ${source}`;
  for await (const { rows } of db.executeBatchesRaw(query, { rowsPerChunk: 10_000 })) {
    console.log(rows.length);
  }
} finally {
  await db.close();
}
```

See [Performance Tuning](https://leonardovida.github.io/drizzle-duckdb/reference/performance) for measurement commands, bulk-load constraints and result-handling details.

## Configuration

```typescript
import { DefaultLogger } from 'drizzle-orm';

const db = await drizzle(':memory:', {
  // Log every query
  logger: new DefaultLogger(),

  // Pool size, preset, or timeout and recycling options
  pool: { size: 8, idleTimeoutMs: 60_000 },

  // Bind a bare Date in sql`...` as TIMESTAMPTZ instead of a naive TIMESTAMP
  dateParams: 'timestamptz', // Default: 'timestamp'

  // Preserve DECIMAL values as strings in raw, streaming and nested reads
  decimalMode: 'string', // Default: 'number'

  // Legacy raw SQL join qualification heuristic, opt in only if needed
  qualifyRawJoinColumns: false,

  // Throw on Postgres-style array literals like '{1,2,3}' (default: false)
  rejectStringArrayLiterals: false,

  // Relations from defineRelations() for relational queries
  relations,
});
```

`pool` and `ducklake` apply only to the path and `{ connection }` forms. The other options also work with `drizzle(connection, { ... })`. See [Configuration](https://leonardovida.github.io/drizzle-duckdb/reference/configuration) for the full list.

## DuckDB Types

DuckDB-specific column helpers include `duckDbList`, `duckDbArray`, `duckDbStruct`, `duckDbUnion`, `duckDbVariant`, `duckDbMap`, `duckDbJson`, `duckDbBlob`, `duckDbInet`, `duckDbInterval`, `duckDbTimestamp`, `duckDbDate` and `duckDbTime`.

- For mixed values in one column, use `duckDbVariant('payload')` with a recent 1.5 or 2.0 client.
- For nanosecond instants on DuckDB 2.0, use `duckDbTimestamp('at', { duckDbType: 'TIMESTAMPTZ_NS', mode: 'string' })`. String mode preserves all nine fractional digits.
- Postgres `json` and `jsonb` columns are rejected. Use `duckDbJson()`.
- Browser-safe imports live under `@duckdbfan/drizzle-duckdb/helpers`. Introspection emits this path.

See [Column Types](https://leonardovida.github.io/drizzle-duckdb/api/columns) for the full API.

### Arrays

DuckDB supports `@>`, `<@` and `&&` on lists and fixed-size arrays, so Drizzle's `arrayContains`, `arrayContained` and `arrayOverlaps` work unchanged. The DuckDB helpers emit `array_has_all` and `array_has_any`:

```typescript
import {
  duckDbArrayContained,
  duckDbArrayContains,
  duckDbArrayOverlaps,
} from '@duckdbfan/drizzle-duckdb';

// Tags include every value
db.select().from(products).where(duckDbArrayContains(products.tags, ['electronics', 'sale']));

// Tags are a subset of the values
db.select().from(products).where(duckDbArrayContained(products.tags, ['electronics', 'sale', 'featured']));

// Tags share at least one value
db.select().from(products).where(duckDbArrayOverlaps(products.tags, ['electronics', 'books']));
```

First-dimension `array_lower(a, 1)` and `array_upper(a, 1)` calls are rewritten to `array_length` expressions, because DuckDB lacks those functions.

## Transactions

```typescript
await db.transaction(async (tx) => {
  await tx.insert(accounts).values({ balance: 100 });
  await tx.update(accounts).set({ balance: 50 }).where(eq(accounts.id, 1));
});
```

DuckDB differs from Postgres here:

- There is no `SAVEPOINT`. Nested transactions reuse the outer one, so an inner rollback aborts everything.
- Without a pool, other `db` queries wait while a transaction is open on the shared connection, instead of joining it.
- DuckDB 2.0 aborts the transaction on any failed statement. DuckDB 1.x keeps it open after parser, binder and catalog errors. If DuckDB aborts a transaction, catching the error inside the callback cannot save earlier writes.
- DuckDB has no `SET TRANSACTION`, so `db.transaction()` rejects when it receives a `config` argument (`isolationLevel`, `accessMode`, `deferrable`).

## Migrations

```typescript
import { migrate } from '@duckdbfan/drizzle-duckdb';

await migrate(db, { migrationsFolder: './drizzle' });
```

Metadata goes to `drizzle.__drizzle_migrations` by default. Concurrent `migrate()` calls apply each migration once, and DuckLake works as the default catalog. See [Migrations](https://leonardovida.github.io/drizzle-duckdb/features/migrations) for configuration.

## Schema Introspection

Generate a Drizzle schema from an existing database with the CLI:

```bash
bunx duckdb-introspect --url ./my-database.duckdb --out ./drizzle/schema.ts
```

Or from code:

```typescript
import { introspect } from '@duckdbfan/drizzle-duckdb';

const result = await introspect(db, {
  schemas: ['main'],
  includeViews: true,
});

console.log(result.files.schemaTs);
```

See [Introspection](https://leonardovida.github.io/drizzle-duckdb/features/introspection) for all options.

## Analytics and MotherDuck Helpers

The package ships composable SQL helpers for analytical work:

- OLAP helpers such as `sumN`, `percentileCont`, window helpers and the `olap()` grouped measures builder.
- Lance vector, full-text and hybrid search.
- MotherDuck table functions for Dives, Flights, Guides, file listings and access tokens, plus session identity scalars such as `mdCurrentEmail()` and `mdIsRoleInSession()`. Use `mdListGuides()` to find Guides by topic or reference and `mdListGuideGrantees(id)` to check read access.
- With a current MotherDuck extension for DuckDB 2.0.1, [sync a Flight from GitHub](https://leonardovida.github.io/drizzle-duckdb/api/olap-helpers#sync-a-flight-from-github) with `mdCreateFlightFromGitHub()` or `mdUpdateFlightFromGitHub()`. Read the commit from `origin.github` on a Flight version and query hours per run with `mdFlightUsage()`.
- Typed MotherDuck AI builders: `mdPromptJev()` classifies text or images and `mdPrompt()` generates text or structured output.
- `duckLakeMergeAdjacentFiles()` for DuckLake compaction.
- Batch and Arrow reads through `db.executeBatches()`, `db.executeBatchesRaw()` and `db.executeArrow()`.
- Fast bulk loads through `db.appendRows()`, which uses DuckDB's appender instead of an INSERT statement.

```typescript
import { sql } from 'drizzle-orm';
import { mdCreateFlight, mdListDives, mdRunFlight } from '@duckdbfan/drizzle-duckdb';

const dives = await db.execute(sql`
  select id, title, updated_at
  from ${mdListDives({ limit: 10, includeOrgShares: true })}
  order by updated_at desc
`);

const [flight] = await db.execute(sql`
  select flight_id, status
  from ${mdCreateFlight({
    name: 'daily-refresh',
    sourceCode: 'print("hello")',
    scheduleCron: '0 0 * * *',
    maxRuntimeSec: 1_800,
    instanceType: 'F16',
  })}
`);

await db.execute(sql`
  select run_number, status
  from ${mdRunFlight(String(flight.flight_id))}
`);
```

The Job helpers and older Flight aliases such as `mdJobs()` and `mdFlights()` were removed in 3.0. See [Upgrading to v3](https://leonardovida.github.io/drizzle-duckdb/reference/upgrading-to-v3) for their replacements, [OLAP Helpers](https://leonardovida.github.io/drizzle-duckdb/api/olap-helpers) for the full list, Flight options and log pagination, and [MotherDuck](https://leonardovida.github.io/drizzle-duckdb/integrations/motherduck) for the AI builders.

## Known Limitations

| Feature               | Status                                                                        |
| --------------------- | ----------------------------------------------------------------------------- |
| Basic CRUD operations | Full support                                                                  |
| Joins and subqueries  | Full support                                                                  |
| Transactions          | No savepoints (nested transactions reuse the outer one). Config rejects    |
| JSON/JSONB columns    | Use `duckDbJson()` instead                                                    |
| Prepared statements   | Prepared on every run. No statement cache and no named statements             |
| Streaming results     | Chunked reads via `executeBatches()`, no cursor streaming                     |
| Concurrent queries    | One query per connection. Use pooling for parallelism                         |

See [Limitations](https://leonardovida.github.io/drizzle-duckdb/reference/limitations) for details.

## Examples

- **[Parquet Analytics](./example/parquet-analytics.ts)**: typed selections and grouped measures over Parquet files without importing tables
- **[MotherDuck NYC Taxi](./example/motherduck-nyc-taxi.ts)** queries the sample share or the public NYC taxi Parquet file with a connection pool
- **[Analytics Dashboard](./example/analytics-dashboard.ts)**: local in-memory analytics with DuckDB types and Parquet loading
- **[DuckLake Local](./example/ducklake-local.ts)** and **[DuckLake on MotherDuck](./example/ducklake-motherduck.ts)**: attach a DuckLake catalog

Run them from the repository root:

```bash
bun example/analytics-dashboard.ts
MOTHERDUCK_TOKEN=your_token bun example/motherduck-nyc-taxi.ts
```

See [example/README.md](./example/README.md) for the full list.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for the guide and [SECURITY.md](./SECURITY.md) to report a vulnerability.

```bash
bun install      # install dependencies
bun run test     # run tests (Vitest, not `bun test`)
bun run t        # watch mode with the UI
bun run build    # build dist/
```

Include tests for new features in `test/<feature>.test.ts`, note any DuckDB quirks you hit, and use short imperative commit messages.

## License

[Apache-2.0](./LICENSE)
