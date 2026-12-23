---
layout: default
title: DuckDBDatabase
parent: API Reference
nav_order: 2
---

# DuckDBDatabase

The `DuckDBDatabase` class extends Drizzle's `PgAsyncDatabase` with DuckDB-specific handling. It's the main interface for executing queries.

## Class Overview

```typescript
class DuckDBDatabase<
  TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncDatabase<DuckDBQueryResultHKT, TRelations> {
  select(): DuckDBSelectBuilder<undefined>;
  select<TSelection>(fields: TSelection): DuckDBSelectBuilder<TSelection>;
  insert<TTable>(table: TTable): InsertBuilder<TTable>;
  update<TTable>(table: TTable): UpdateBuilder<TTable>;
  delete<TTable>(table: TTable): DeleteBuilder<TTable>;
  execute<T>(query: SQL): Promise<T[]>;
  transaction<T>(
    fn: (tx: DuckDBTransaction) => Promise<T>,
    config?: PgTransactionConfig // not supported, rejects
  ): Promise<T>;
  $with(alias: string): WithBuilder;

  // DuckDB additions
  appendRows<TTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[]
  ): Promise<number>;
  executeBatches<TRow>(
    query: TypedRowsQuery<TRow>, // a query builder
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<TRow[]>;
  executeBatches<T>(
    query: SQLWrapper | string,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<T[]>;
  executeBatchesRaw(
    query: SQLWrapper | string,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<{ columns: string[]; rows: unknown[][] }>;
  executeArrow(query: SQLWrapper | string): Promise<unknown>;
  close(): Promise<void>;

  readonly $client: DuckDBClientLike; // connection or pool
  readonly $instance?: DuckDBInstance; // set by the connection-string forms
}
```

## Methods

### select()

Execute a SELECT query.

```typescript
// Select all columns
const users = await db.select().from(usersTable);

// Select specific fields
const names = await db
  .select({ id: usersTable.id, name: usersTable.name })
  .from(usersTable);

// With WHERE clause
import { eq, and, gt } from 'drizzle-orm';

const activeUsers = await db
  .select()
  .from(usersTable)
  .where(eq(usersTable.active, true));

// With joins
const usersWithOrders = await db
  .select()
  .from(usersTable)
  .leftJoin(ordersTable, eq(usersTable.id, ordersTable.userId));
```

Selected columns that share a name, such as `id` from two joined tables, would collide in the result. The driver gives selected columns unique aliases so each field maps back correctly. This applies to `select()`, `selectDistinct()`, `selectDistinctOn()`, `with()` and `$with()`, on both `db` and the transaction object `tx`.

### insert()

Execute an INSERT query.

```typescript
// Insert single row
await db.insert(usersTable).values({
  name: 'Alice',
  email: 'alice@example.com',
});

// Insert multiple rows
await db.insert(usersTable).values([
  { name: 'Alice', email: 'alice@example.com' },
  { name: 'Bob', email: 'bob@example.com' },
]);

// Insert with returning
const [newUser] = await db
  .insert(usersTable)
  .values({ name: 'Alice', email: 'alice@example.com' })
  .returning();
```

### appendRows()

Append rows with DuckDB's appender instead of an INSERT statement. Use it to load many rows: it skips SQL building and parameter binding, and is many times faster than `insert()` for large batches. Returns the number of rows appended.

```typescript
const count = await db.appendRows(usersTable, [
  { name: 'Alice', email: 'alice@example.com' },
  { name: 'Bob', email: 'bob@example.com' },
]);

// Together with other writes
await db.transaction(async (tx) => {
  await tx.delete(usersTable);
  await tx.appendRows(usersTable, rows);
});
```

| Behavior                  | `insert()`          | `appendRows()`                                |
| ------------------------- | ------------------- | --------------------------------------------- |
| Missing keys              | Column default      | Constant column default                       |
| `RETURNING`               | Yes                 | No                                            |
| `ON CONFLICT`             | Yes                 | No                                            |
| SQL values                | Yes                 | No. Throws and names the column               |
| Struct, union and variant | Yes                 | No. Also lists and maps of objects or Buffers |
| Generated columns         | Yes                 | No                                            |
| On failure                | Nothing is inserted | Nothing is appended                           |
| pg_duckdb clients         | Yes                 | No                                            |

The appender cannot evaluate a default that is not constant, such as `nextval('...')` or a random value. If a row leaves such a column out, `appendRows()` throws and names the column. Set it in every row, use `$defaultFn()` in the table definition, or use `insert()`.

### update()

Execute an UPDATE query.

```typescript
// Update with WHERE
await db
  .update(usersTable)
  .set({ name: 'New Name' })
  .where(eq(usersTable.id, 1));

// Update with returning
const [updated] = await db
  .update(usersTable)
  .set({ active: false })
  .where(eq(usersTable.id, 1))
  .returning();
```

### delete()

Execute a DELETE query.

```typescript
// Delete with WHERE
await db.delete(usersTable).where(eq(usersTable.id, 1));

// Delete with returning
const [deleted] = await db
  .delete(usersTable)
  .where(eq(usersTable.id, 1))
  .returning();
```

### execute()

Execute raw SQL queries.

```typescript
import { sql } from 'drizzle-orm';

// Execute DDL
await db.execute(sql`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL
  )
`);

// Execute with type parameter. COUNT(*) is a BIGINT, which reads as a bigint
const result = await db.execute<{ count: bigint }>(
  sql`SELECT COUNT(*) as count FROM users`
);
console.log(Number(result[0].count));

// Execute with parameters
const userId = 1;
const user = await db.execute<{ id: number; name: string }>(
  sql`SELECT * FROM users WHERE id = ${userId}`
);
```

`execute()` returns `@duckdb/node-api` values without column decoders: `BIGINT` and `HUGEINT` as `bigint`, `DECIMAL` as a number and `INTERVAL` as `{ months, days, micros }`. See [Result Value Types]({{ '/reference/limitations' | relative_url }}#result-value-types) and [Plain JavaScript Values]({{ '/reference/limitations' | relative_url }}#plain-javascript-values) for how parameters bind.

### transaction()

Execute queries within a transaction.

```typescript
await db.transaction(async (tx) => {
  // All operations use the same transaction
  await tx.insert(usersTable).values({ name: 'Alice' });
  await tx
    .update(accountsTable)
    .set({ balance: sql`balance - 100` })
    .where(eq(accountsTable.userId, 1));
});
```

{: .warning }

> **Savepoint Limitation**
>
> DuckDB 1.x and 2.0 do not support `SAVEPOINT`. Nested transactions reuse the outer transaction, and a rollback in a nested transaction aborts the entire transaction.

A statement that fails inside the callback aborts the DuckDB transaction. If you catch it and continue, `db.transaction()` rolls back and rejects with `DuckDB aborted the transaction because a statement inside it failed. ...`, with the statement error as `cause`.

DuckDB has no `SET TRANSACTION`, so passing the optional `config` argument (`isolationLevel`, `accessMode`, `deferrable`) rejects before the transaction begins. See [Transactions]({{ '/core/transactions' | relative_url }}).

```typescript
// This behaves differently than Postgres!
await db.transaction(async (tx) => {
  await tx.insert(usersTable).values({ name: 'Alice' });

  // Inner "transaction" reuses outer
  await tx.transaction(async (innerTx) => {
    await innerTx.insert(usersTable).values({ name: 'Bob' });
    // Rolling back here aborts EVERYTHING
    innerTx.rollback();
  });
});
// Neither Alice nor Bob are inserted
```

The transaction object `tx` also has `appendRows()`, `executeBatches()`, `executeBatchesRaw()` and `executeArrow()`. On a pool, all of them run on the connection pinned for the transaction.

### executeBatches()

Stream a query in batches instead of materializing the whole result. `rowsPerChunk` defaults to 100,000. On a pool, one connection is held until the generator finishes.

Pass a query builder to get the same typed and decoded rows as awaiting it:

```typescript
const query = db.select().from(ordersTable).orderBy(ordersTable.id);
for await (const rows of db.executeBatches(query, { rowsPerChunk: 50_000 })) {
  console.log(rows.length, rows[0].id);
}
```

Relational queries such as `db.query.orders.findMany()` work too. A `sql` template or a string yields undecoded rows, as `execute()` does. Pass the row type yourself:

```typescript
for await (const rows of db.executeBatches<{ id: number }>(
  sql`select id from ${ordersTable} order by id`
)) {
  console.log(rows.length);
}
```

While the stream is open, its connection cannot run other queries. DuckDB would close the open result, so on a single connection or inside a transaction any other query throws `This connection is streaming a result from executeBatches()` until the loop finishes or breaks. On a pool outside a transaction, other queries run on other connections.

### executeBatchesRaw()

Each batch is `{ columns, rows }` with rows as undecoded arrays. This skips building one object per row. It accepts a query builder, a `sql` template or a string.

```typescript
for await (const { columns, rows } of db.executeBatchesRaw(
  sql`select * from ${ordersTable}`
)) {
  console.log(columns, rows.length);
}
```

### executeArrow()

Run a query and return columnar data. If the client result exposes an Arrow API (`toArrow()` or `getArrowTable()`), that result is returned. `@duckdb/node-api` does not expose one, so with it you get column-major JavaScript arrays:

```typescript
const columns = await db.executeArrow(sql`select 1 as a, 'x' as b`);
// { a: [1], b: ['x'] }
```

The return type is `unknown`. Cast it to the shape you expect. Duplicate column names get the same suffixes as in `execute()`, so `select 1 as a, 2 as a` returns `{ a: [1], a_1: [2] }`.

### close()

Close the pool or connection in `$client`, then the DuckDB instance in `$instance` when one exists. Call it when you created the database with a connection string or `{ connection }`:

```typescript
const db = await drizzle('./app.duckdb');
try {
  // ...
} finally {
  await db.close();
}
```

If you passed your own client, `close()` closes that client too, but not the `DuckDBInstance` it came from.

Queries still running when you call `close()` are interrupted and reject instead of staying pending. `close()` waits up to 5 seconds for them to settle before it disconnects. An open `executeBatches()` loop throws on its next chunk. Interrupted and later queries reject with `DuckDB connection is closed. The query was interrupted or not started because the connection or its pool was closed.`, or with `DuckDB connection pool is closed` when they run on a pool.

With the connection-string forms, databases on the same file share one DuckDB instance. Closing one of them leaves the others usable. See [One instance per file per process]({{ '/api/drizzle' | relative_url }}#one-instance-per-file-per-process).

### $client and $instance

`$client` is the connection or pool that queries run on. `$instance` is the `DuckDBInstance` the driver created for the connection-string forms. It is `undefined` when you passed your own client.

```typescript
const db = await drizzle(':memory:');
const pool = db.$client; // DuckDBConnectionPool
const instance = db.$instance; // DuckDBInstance
```

### $with()

Create Common Table Expressions (CTEs).

```typescript
// Define a CTE
const regionalSales = db.$with('regional_sales').as(
  db
    .select({
      region: ordersTable.region,
      totalSales: sql<number>`sum(${ordersTable.amount})`.as('total_sales'),
    })
    .from(ordersTable)
    .groupBy(ordersTable.region)
);

// Use the CTE
const result = await db
  .with(regionalSales)
  .select()
  .from(regionalSales)
  .where(gt(regionalSales.totalSales, 1000));
```

Fields of a CTE, a subquery built with `.as()` or a view render qualified by its name, for example `"regional_sales"."total_sales"`. Joining a CTE or subquery on a column name that another source also has therefore works without an ambiguity error.

## Query Building

The database instance inherits all query building capabilities from Drizzle ORM:

```typescript
import { eq, and, or, gt, lt, like, inArray, sql } from 'drizzle-orm';

// Complex WHERE clauses
const results = await db
  .select()
  .from(usersTable)
  .where(
    and(
      eq(usersTable.active, true),
      or(gt(usersTable.age, 18), like(usersTable.role, '%admin%'))
    )
  );

// ORDER BY
const sorted = await db
  .select()
  .from(usersTable)
  .orderBy(desc(usersTable.createdAt));

// LIMIT and OFFSET
const page = await db.select().from(usersTable).limit(10).offset(20);

// GROUP BY and HAVING
import { count, sum, avg } from 'drizzle-orm';

const stats = await db
  .select({
    category: productsTable.category,
    totalProducts: count(),
    avgPrice: avg(productsTable.price),
  })
  .from(productsTable)
  .groupBy(productsTable.category)
  .having(gt(count(), 5));
```

## See Also

- [drizzle()]({{ '/api/drizzle' | relative_url }}): creating a database instance
- [Queries]({{ '/core/queries' | relative_url }}): query patterns guide
- [Transactions]({{ '/core/transactions' | relative_url }}): transaction handling
