---
layout: default
title: Transactions
parent: Core Concepts
nav_order: 4
---

# Transactions

Execute multiple operations atomically with transaction support.

## Basic Usage

```typescript
await db.transaction(async (tx) => {
  // All operations in this block are atomic
  await tx.insert(users).values({ name: 'Alice', email: 'alice@example.com' });
  await tx
    .update(accounts)
    .set({ balance: sql`balance - 100` })
    .where(eq(accounts.userId, 1));
  await tx
    .update(accounts)
    .set({ balance: sql`balance + 100` })
    .where(eq(accounts.userId, 2));
});
```

If any operation fails, all changes are rolled back.

## Pooling and Transactions

When you create a database with connection pooling (`drizzle(':memory:', { pool: { size: 4 } })` or the async connection-string form), transactions **pin a single pooled connection** for their entire lifetime. `BEGIN`, all queries in the callback, and `COMMIT`/`ROLLBACK` run on that one connection to keep the transaction atomic. No extra configuration is required. Non-transactional queries still use the pool. A `pg.Pool` passed to `drizzle()` for pg_duckdb works the same way, with one pooled client per transaction.

Without a pool (`pool: false`, or a single connection or `pg.Client` passed to `drizzle()`), the database and its transactions share one connection. While a transaction is open, other `db` queries wait until it commits or rolls back, so they cannot join it, abort it or be rolled back with it. Concurrent `db.transaction()` calls run one after another. Queries through `db` from inside the transaction callback run immediately and take part in the transaction.

## Streaming Inside a Transaction

`tx.executeBatches()` streams on the transaction's connection. Until the loop finishes or breaks, any other query on `tx` throws `This connection is streaming a result from executeBatches()`, because DuckDB would end the open result early. Collect what you need inside the loop and write after it:

```typescript
await db.transaction(async (tx) => {
  const ids: number[] = [];
  for await (const chunk of tx.executeBatches<{ id: number }>(
    sql`select id from ${orders} where status = 'pending'`
  )) {
    ids.push(...chunk.map((row) => row.id));
  }
  // The stream is closed, so tx can run other queries again
  await tx
    .update(orders)
    .set({ status: 'queued' })
    .where(inArray(orders.id, ids));
});
```

A stream that is still open when the callback returns is closed before `COMMIT` or `ROLLBACK`. Reading it afterwards throws instead of silently ending early.

Run and await all transaction queries inside the callback. A saved `tx`, a
prepared query built from it, or a lazy query that starts after the callback
ends will reject. To reuse a query outside a transaction, prepare it on `db`.
On a shared connection, use `tx.transaction()` for nested work. A second
`db.transaction()` inside the callback rejects before sending another `BEGIN`.

## With Return Value

```typescript
const newUser = await db.transaction(async (tx) => {
  const [user] = await tx
    .insert(users)
    .values({ name: 'Alice', email: 'alice@example.com' })
    .returning();

  await tx.insert(profiles).values({ userId: user.id, bio: 'Hello!' });

  return user;
});

console.log(newUser.id);
```

## Manual Rollback

```typescript
await db.transaction(async (tx) => {
  await tx.insert(users).values({ name: 'Alice' });

  const balance = await tx
    .select({ balance: accounts.balance })
    .from(accounts)
    .where(eq(accounts.userId, 1));

  if (balance[0].balance < 100) {
    tx.rollback(); // Aborts the entire transaction
    return;
  }

  await tx
    .update(accounts)
    .set({ balance: sql`balance - 100` })
    .where(eq(accounts.userId, 1));
});
```

## Error Handling

```typescript
try {
  await db.transaction(async (tx) => {
    await tx
      .insert(users)
      .values({ name: 'Alice', email: 'alice@example.com' });
    await tx.insert(users).values({ name: 'Bob', email: 'alice@example.com' }); // Duplicate email
  });
} catch (error) {
  // Transaction rolled back automatically
  console.error('Transaction failed:', error);
}
```

### A Failed Statement Aborts the Transaction

DuckDB aborts the whole transaction when any statement fails. Catching the error does not keep earlier writes. Validate before writing, or run the risky write in its own `db.transaction()`.

If you catch the statement error inside the callback and let the callback finish, `db.transaction()` still rejects. It rolls back and throws this error, with the statement error as `cause`:

```
DuckDB aborted the transaction because a statement inside it failed. No changes were committed. Rethrow the statement error, or catch it outside db.transaction(), instead of continuing the transaction.
```

```typescript
try {
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ id: 1, name: 'Alice' });
    try {
      await tx.insert(users).values({ id: 1, name: 'Alice again' }); // duplicate key
    } catch {
      // Catching here does not save the first insert
    }
  });
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error.message); // DuckDB aborted the transaction ...
  console.error(error.cause); // the constraint error
}
```

On DuckDB 1.x, parser errors and catalog errors, such as a typo in SQL or a missing table, do not abort the transaction, and it can continue after you catch them. DuckDB 2.0 aborts the transaction on every failed statement, including those.

If `COMMIT` itself fails, `db.transaction()` rejects with the commit error.

## Transaction Config

{: .warning }

> **Not Supported**
>
> DuckDB has no `SET TRANSACTION` statement. When `db.transaction(fn, config)` receives a `config` argument, with options such as `isolationLevel`, `accessMode` and `deferrable`, it rejects before the transaction begins: `Transaction config is not supported by DuckDB, which has no SET TRANSACTION statement. Remove the config argument (isolationLevel, accessMode, deferrable).` An object with no option set, such as `{}`, is accepted. `tx.setTransaction(config)` rejects with the same error, and `tx.setTransaction()` without config resolves. Remove the config argument.

## Important Limitation: No Savepoints

{: .warning }

> **DuckDB Limitation**
>
> DuckDB 1.x and 2.0 do **not** support `SAVEPOINT`. On a DuckDB connection, nested `tx.transaction()` calls run inside the outer transaction and the driver sends no `SAVEPOINT`. A pg_duckdb client speaks Postgres, so its first nested call tries a savepoint once per dialect instance and falls back after a syntax error.

### What Happens with Nested Transactions

- The nested callback's writes belong to the outer transaction. They commit or roll back with it.
- If the nested callback throws, including through `innerTx.rollback()`, the outer transaction is marked for rollback. Catching the error in the outer callback does not help: `db.transaction()` rolls back and rejects with Drizzle's `TransactionRollbackError`, whose message says that DuckDB has no savepoints and whose `cause` is the nested error.

```typescript
await db.transaction(async (tx) => {
  await tx.insert(users).values({ name: 'Alice' });

  // This "nested" transaction actually reuses the outer transaction
  await tx.transaction(async (innerTx) => {
    await innerTx.insert(users).values({ name: 'Bob' });

    // This rollback aborts THE ENTIRE TRANSACTION
    innerTx.rollback();
  });
});

// Result: Neither Alice nor Bob are inserted!
```

### Workarounds

**Option 1: Avoid nested transactions**

```typescript
// Don't do this
await db.transaction(async (tx) => {
  await tx.transaction(async (innerTx) => { ... });
});

// Do this instead
await db.transaction(async (tx) => {
  // Keep everything at one level
  await tx.insert(users).values({ name: 'Alice' });
  await tx.insert(users).values({ name: 'Bob' });
});
```

**Option 2: Use separate transactions**

Run the risky write in its own top-level `db.transaction()`:

```typescript
// First transaction
await db.transaction(async (tx) => {
  await tx.insert(users).values({ name: 'Alice' });
});

// Second transaction (independent)
try {
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ name: 'Bob' });
  });
} catch (error) {
  // Only Bob's transaction failed, Alice is committed
}
```

## Transaction Patterns

### All-or-Nothing

```typescript
async function transferFunds(fromId: number, toId: number, amount: number) {
  await db.transaction(async (tx) => {
    // Deduct from source
    const [from] = await tx
      .update(accounts)
      .set({ balance: sql`balance - ${amount}` })
      .where(eq(accounts.id, fromId))
      .returning();

    if (from.balance < 0) {
      // Throwing rolls the transaction back
      throw new Error('Insufficient funds');
    }

    // Add to destination
    await tx
      .update(accounts)
      .set({ balance: sql`balance + ${amount}` })
      .where(eq(accounts.id, toId));
  });
}
```

### Idempotent Operations

```typescript
async function ensureUserExists(email: string, name: string) {
  return await db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(users)
      .where(eq(users.email, email));

    if (existing.length > 0) {
      return existing[0];
    }

    const [newUser] = await tx
      .insert(users)
      .values({ email, name })
      .returning();

    return newUser;
  });
}
```

### Batch with Validation

```typescript
async function createOrderWithItems(
  userId: number,
  items: Array<{ productId: number; quantity: number }>
) {
  return await db.transaction(async (tx) => {
    // Validate all products exist and have stock
    for (const item of items) {
      const [product] = await tx
        .select()
        .from(products)
        .where(eq(products.id, item.productId));

      if (!product) {
        throw new Error(`Product ${item.productId} not found`);
      }

      if (product.stock < item.quantity) {
        throw new Error(`Insufficient stock for ${product.name}`);
      }
    }

    // Create order
    const [order] = await tx
      .insert(orders)
      .values({ userId, status: 'pending' })
      .returning();

    // Create order items and update stock
    for (const item of items) {
      await tx.insert(orderItems).values({
        orderId: order.id,
        productId: item.productId,
        quantity: item.quantity,
      });

      await tx
        .update(products)
        .set({ stock: sql`stock - ${item.quantity}` })
        .where(eq(products.id, item.productId));
    }

    return order;
  });
}
```

## See Also

- [DuckDBDatabase]({{ '/api/database' | relative_url }}): transaction API
- [Limitations]({{ '/reference/limitations' | relative_url }}): savepoint limitation details
- [Queries]({{ '/core/queries' | relative_url }}): query patterns
