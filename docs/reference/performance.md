---
layout: default
title: Performance Tuning
parent: Reference
nav_order: 5
---

# Performance Tuning

Settings and query patterns that affect DuckDB throughput and latency.

## Quick Wins

- Use a connection pool for concurrent queries. See [Connection Pooling](#connection-pooling).
- Load many rows with `db.appendRows()` instead of `db.insert()`. See [Bulk Loading](#bulk-loading).
- Stream large results with `db.executeBatches()`. See [Streaming Large Results](#streaming-large-results).
- Select only the columns you need.

## Bulk Loading

`db.insert().values(rows)` builds one SQL statement with a parameter for every value. For 10,000 rows of 6 columns that is 60,000 parameters, and most of the time goes to building the SQL and binding them.

`db.appendRows(table, rows)` writes the rows through DuckDB's appender, which skips SQL and parameters:

```typescript
const count = await db.appendRows(events, rows); // number of rows appended
```

For batches of at least 512 rows, the driver can group compatible values into DuckDB data chunks. This cuts the number of calls into the native client. Use the JavaScript types below to keep the whole batch on this path.

| DuckDB column                                                | JavaScript value                                |
| ------------------------------------------------------------ | ----------------------------------------------- |
| `TINYINT`, `SMALLINT`, `INTEGER` and their unsigned variants | An integer `number` in the column's range       |
| `BIGINT`, `UBIGINT`                                          | A `bigint` in the column's range                |
| `DOUBLE`, `BOOLEAN`, `VARCHAR`                               | A `number`, `boolean` or `string`, respectively |

Nulls work on this path. If a value needs a cast or a database default, DuckDB handles the current chunk and the rest of the batch through row appends. Out-of-range integers still raise conversion errors. To compare numeric and mixed-width integer loads, run `bun run perf:run -- test/perf/append.bench.ts`.

- Row objects use the same keys as `db.insert()`. Missing keys take the column default, including `$defaultFn()` values. A database default must be constant. For `nextval()` or random defaults, set the value in every row or use `insert()`.
- There is no `RETURNING` and no `ON CONFLICT`. Use `db.insert()` for those.
- Use `insert()` for `duckDbStruct`, `duckDbVariant`, `duckDbUnion` and lists or maps that hold objects or Buffers. The appender cannot evaluate their SQL expressions.
- Tables with generated columns are not supported.
- It needs an `@duckdb/node-api` connection or pool. pg_duckdb clients throw.
- Either every row is appended or none is. DuckDB's appender writes its buffer every 204,800 rows, so the driver opens a transaction for larger batches unless one is already open. Split a load that is too large for one transaction into several calls.

## Prepared Statements Are Not Cached

Each query is prepared, run once and released. Version 3.0 removed the `prepareCache` option.

DuckDB plans a prepared statement from the table statistics it sees at prepare time. When the statement runs again after the data changed, the old plan can return wrong results. With DuckDB 1.4.4 and 1.5.6, a statement prepared on a small table returned a wrong `count(*)`, corrupted `ORDER BY` values and a "statistics are corrupt" error after rows were added. Preparing per run costs about 50 microseconds per query and avoids this.

## Connection Pooling

Use connection pooling for applications with concurrent database access.

### Basic Pool Setup

```typescript
import { createDuckDBConnectionPool } from '@duckdbfan/drizzle-duckdb';

const pool = createDuckDBConnectionPool(instance, {
  size: 8, // Number of connections
  acquireTimeout: 30000, // Max wait time (ms)
  maxWaitingRequests: 100, // Max queued requests
});

const db = drizzle({ client: pool });
```

### Pool Presets for MotherDuck

```typescript
// Optimized presets for MotherDuck instance types
const db = await drizzle('md:', { pool: 'standard' });
```

| Preset     | Pool Size | Use Case             |
| ---------- | --------- | -------------------- |
| `memory`   | 4         | In-memory databases  |
| `local`    | 8         | Local file databases |
| `pulse`    | 4         | MotherDuck Pulse     |
| `standard` | 6         | MotherDuck Standard  |
| `jumbo`    | 8         | MotherDuck Jumbo     |
| `mega`     | 12        | MotherDuck Mega      |
| `giga`     | 16        | MotherDuck Giga      |

### Connection Lifecycle

```typescript
const pool = createDuckDBConnectionPool(instance, {
  size: 8,
  maxLifetimeMs: 3600000, // Recycle connections after 1 hour
  idleTimeoutMs: 300000, // Close idle connections after 5 minutes
});
```

### Measure concurrent queries

Run `bun run perf:run -- test/perf/paired.bench.ts -t concurrency` to compare eight simultaneous count queries on one connection and a pool of four. Also test representative queries against your own database. Large scans may already use every available DuckDB thread.

## Streaming Large Results

For queries returning many rows, process each batch before asking for the next one. Saving all the batches in an array keeps the entire result in memory. A smaller `rowsPerChunk` limits the size of each batch your code receives. DuckDB may still fetch a larger native chunk. On pg_duckdb, the client materializes the query before the driver splits the result.

### Batch Streaming

Stream a query builder to get typed, decoded rows:

```typescript
const query = db.select().from(invoices).orderBy(invoices.id);
for await (const rows of db.executeBatches(query, { rowsPerChunk: 10_000 })) {
  for (const row of rows) {
    processInvoice(row.id, row.amount);
  }
}
```

With raw SQL, pass the row type:

```typescript
import { sql } from 'drizzle-orm';

// Keep exact amounts as text without casting every column to VARCHAR.
const query = sql`select id, amount from invoices`;
for await (const rows of db.executeBatches<{ id: bigint; amount: string }>(
  query,
  { rowsPerChunk: 10_000, decimalMode: 'string' }
)) {
  for (const row of rows) {
    processInvoice(row.id, row.amount);
  }
}
```

### Raw Array Streaming

Choose positional rows if the next step already accepts arrays. Both native streaming APIs convert directly to their requested row shape.

```typescript
// Stream raw arrays (no object mapping overhead)
for await (const chunk of db.executeBatchesRaw(
  sql`SELECT id, name FROM users`
)) {
  // chunk.columns: string[]
  // chunk.rows: unknown[][]
  for (const row of chunk.rows) {
    const id = row[0];
    const name = row[1];
  }
}
```

### Columnar Results

`executeArrow()` returns column-major data:

```typescript
const columns = await db.executeArrow(sql`SELECT id, name FROM users`);
// { id: [1, 2, ...], name: ['Alice', 'Bob', ...] }
```

It returns an Arrow table only when the client result exposes an Arrow API. `@duckdb/node-api` does not, so with it you get plain JavaScript arrays keyed by column name. The whole result is materialized.

### Measure materialization and streaming

Run `bun run perf:run` to compare native rows, raw objects, builders, columnar output, streaming, concurrency and exact decimal conversion. Benchmarks validate row counts or checksums. The output includes throughput and relative margin of error, with runtime, CPU, dependency and dataset metadata in `action-bench.json.meta.json`. Raw Vitest measurements are saved under `perf-results/`.

Use `bun run perf:compare -- --fail-on-regression old.json new.json` to reject missing measurements or a throughput drop beyond the threshold and reported uncertainty. Both inputs accept `action-bench.json` or raw Vitest reports under `perf-results/`. For repeated runs, pass comma-separated paths on each side, such as `old1.json,old2.json new1.json,new2.json`. `--allow-new` permits added benchmarks, while removed benchmarks still fail. Pull requests measure their base revision on the same runner before applying this gate. Historical action reports use a `105.2631579%` worsening ratio for a 5% throughput drop and report alerts without independently failing the job.

After building, run `node --expose-gc scripts/measure-memory.ts` with Node 24 or newer for separate-process memory comparisons. It saves RSS observations and checksums in `perf-results/memory.json`. The `stream` and `objects` cases read the same rows in positional and object batches. RSS is sampled, so observed peaks are lower bounds.

Pools expose `pool.stats()` for current leases, idle connections, pending creation, queue depth, queue wait time, timeouts and recycling. Measure these counters before changing the pool size.

## Query Optimization

### Use Specific Column Selection

```typescript
// Slower: fetches all columns
const users = await db.select().from(usersTable);

// Faster: fetch only needed columns
const users = await db
  .select({ id: usersTable.id, name: usersTable.name })
  .from(usersTable);
```

Compare projections on the same table with the same filters and row count. The time saved depends on the selected types and the volume of data that crosses into JavaScript.

### Prefer Native DuckDB Types

Use DuckDB-native column helpers instead of Postgres equivalents. `duckDbList`, `duckDbJson` and the other helpers are column builders. They wrap values at bind time, so pass plain arrays and objects:

```typescript
import { duckDbList, duckDbJson } from '@duckdbfan/drizzle-duckdb';

const table = pgTable('items', {
  tags: duckDbList<string>('tags', 'VARCHAR'),
  metadata: duckDbJson<{ key: string }>('metadata'),
});

await db.insert(table).values({
  tags: ['a', 'b', 'c'],
  metadata: { key: 'value' },
});
```

### Use Indexes

DuckDB supports indexes for point lookups:

```typescript
await db.execute(sql`
  CREATE INDEX users_email_idx ON users(email)
`);
```

### Leverage DuckDB's Columnar Engine

DuckDB is built for analytical queries. Structure queries to benefit from columnar processing:

```typescript
// Good: Aggregation on large dataset (DuckDB strength)
const stats = await db
  .select({
    category: products.category,
    total: sql<number>`sum(${products.price})`,
    count: sql<number>`count(*)`.mapWith(Number), // COUNT reads as a bigint otherwise
  })
  .from(products)
  .groupBy(products.category);

// Also efficient: Filtered scans with predicates
const filtered = await db
  .select()
  .from(events)
  .where(and(gte(events.timestamp, startDate), eq(events.type, 'purchase')));
```

## Migrating from PostgreSQL

When migrating from PostgreSQL, consider these performance differences:

### Array Operators

PostgreSQL array operators (`@>`, `<@`, `&&`) run natively in DuckDB and are not rewritten, so they add no parsing overhead. The DuckDB-named helpers produce the equivalent `array_has_*` calls:

```typescript
import { arrayHasAll, arrayHasAny } from '@duckdbfan/drizzle-duckdb';

// Postgres operator, sent as written
const result = await db
  .select()
  .from(posts)
  .where(sql`${posts.tags} @> ['featured']`);

// DuckDB function names
const result = await db
  .select()
  .from(posts)
  .where(arrayHasAll(posts.tags, ['featured']));

// Overlap check with native helper
const overlapping = await db
  .select()
  .from(posts)
  .where(arrayHasAny(posts.tags, ['featured', 'trending']));
```

### JSON Columns

Use `duckDbJson()` instead of Postgres `json`/`jsonb`:

```typescript
import { duckDbJson } from '@duckdbfan/drizzle-duckdb';

const table = pgTable('events', {
  id: integer('id').primaryKey(),
  // Use this:
  metadata: duckDbJson('metadata'),
  // Not this (throws error):
  // metadata: json('metadata'),
});
```

### CTEs and JOINs

CTEs work as in Postgres. CTE and subquery fields render qualified by their alias, so JOIN conditions on shared column names do not hit ambiguity errors:

```typescript
const cte = db.$with('stats').as(
  db
    .select({
      userId: orders.userId,
      total: sql<number>`sum(${orders.amount})`.as('total'),
    })
    .from(orders)
    .groupBy(orders.userId)
);

// ... on "users"."id" = "stats"."userId"
const result = await db
  .with(cte)
  .select()
  .from(users)
  .leftJoin(cte, eq(users.id, cte.userId));
```

## Monitoring Performance

### Query Timing

Track representative query latency in your runtime environment:

```typescript
const startedAt = Date.now();
await db.select().from(users).limit(1000);
const elapsedMs = Date.now() - startedAt;
console.log(`Query took ${elapsedMs}ms`);
```

### Warm Up the Pool at Startup

For latency-sensitive applications, warm up the connection pool and DuckDB extensions at startup so the first user request does not wait for connection setup or SQL AST cache population:

```typescript
async function warmUp(db) {
  // Run lightweight queries to initialize pooled connections
  await db.select().from(users).limit(1);
  await db.select().from(orders).limit(1);
}

// Call during application startup
await warmUp(db);
```

## Performance Checklist

- [ ] Load large batches with `db.appendRows()`
- [ ] Use connection pooling for concurrent access
- [ ] Stream large result sets with `db.executeBatches()`
- [ ] Select only needed columns
- [ ] Use native DuckDB type helpers (`duckDbList`, `duckDbJson`, etc.)
- [ ] Create indexes for frequently-queried columns
- [ ] Use `duckDbJson()` instead of Postgres `json`/`jsonb`
- [ ] Warm up pooled connections at application startup
- [ ] Track query latency and pool queue behavior in production

## Troubleshooting Slow Queries

### Symptoms and Solutions

| Symptom                                | Likely Cause                | Solution                       |
| -------------------------------------- | --------------------------- | ------------------------------ |
| First query is slow, repeats are fast  | Cold pool or extension init | Warm up connections at startup |
| Large inserts are slow                 | One parameter per value     | Use `db.appendRows()`          |
| Concurrent requests queue up           | Single connection           | Use connection pool            |
| Memory spikes on large results         | Full materialization        | Use streaming                  |
| JOIN queries fail with ambiguous error | Unqualified raw SQL columns | Qualify the columns            |

### Enable Query Logging

```typescript
// Log all executed queries
const db = drizzle(connection, {
  logger: true,
});

// Custom logger
const db = drizzle(connection, {
  logger: {
    logQuery(query, params) {
      console.log('Query:', query);
      console.log('Params:', params);
    },
  },
});
```

## Next Steps

- [Configuration]({{ '/reference/configuration' | relative_url }}): configuration options
- [MotherDuck Integration]({{ '/integrations/motherduck' | relative_url }}): cloud database setup
- [Limitations]({{ '/reference/limitations' | relative_url }}): known differences from Postgres
