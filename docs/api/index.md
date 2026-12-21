---
layout: default
title: API Reference
nav_order: 7
has_children: true
permalink: /api/
---

# API Reference

Complete API documentation for Drizzle DuckDB.

## Main Exports

- [drizzle()]({{ '/api/drizzle' | relative_url }}): create a database instance
- [DuckDBDatabase]({{ '/api/database' | relative_url }}): database class methods
- [Column Types]({{ '/api/columns' | relative_url }}): all column type helpers
- [Array Helpers]({{ '/api/array-helpers' | relative_url }}): array query functions
- [OLAP Helpers]({{ '/api/olap-helpers' | relative_url }}): aggregate helpers and MotherDuck table functions
- [migrate()]({{ '/api/migrate' | relative_url }}): run migrations
- [introspect()]({{ '/api/introspect' | relative_url }}): generate schema from an existing database

## Other Exports

- `createDuckDBConnectionPool()`: build a pool by hand. See [Connection Pooling]({{ '/core/connection' | relative_url }}#connection-pooling)
- `createPgDuckConnectionPool()`: wrap a `pg.Pool` for pg_duckdb. `drizzle()` does this for you when you pass a `pg.Pool`
- `configureDuckLake()`: attach a DuckLake catalog on a single connection. See [DuckLake]({{ '/integrations/ducklake' | relative_url }}#manual-setup)
- `resolvePoolSize()` and `POOL_PRESETS`: the pool size of a preset such as `'standard'`
- `wrapDuckLakePool()`: attach a DuckLake catalog on every connection of a pool you built
- `DuckDBDialect`: the dialect class. `new DuckDBDialect().sqlToQuery(query)` renders SQL the way the driver sends it, without a connection
- `DuckDBSelectBuilder`: the type that `db.select()` returns
- `DuckDbMigrationConfig`: the type of the `migrate()` config argument

## Low-Level Exports

These are building blocks of the driver, exported for libraries that extend it. Applications do not need them.

| Export                                                                                    | Purpose                                                  |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `DuckDBDriver`                                                                            | Builds a session from a client. `drizzle()` uses it      |
| `OlapBuilder`                                                                             | The class that `olap()` returns                          |
| `executeOnClient`, `executeArraysOnClient`, `executeArrowOnClient`                        | Run SQL text on a connection or pool                     |
| `appendRowsOnClient`, `APPEND_DEFAULT`                                                    | Append rows, and the marker for a column default         |
| `prepareParams`, `wrapperToNodeApiValue`                                                  | Convert parameters to `@duckdb/node-api` values          |
| `isPool`, `closeClientConnection`, `closeDuckDbInstance`                                  | Inspect and close clients                                |
| `wrapList`, `wrapArray`, `wrapStruct`, `wrapMap`, `wrapBlob`, `wrapJson`, `wrapTimestamp` | Tag a value with its DuckDB type for a raw SQL parameter |
| `isDuckDBWrapper`, `DUCKDB_VALUE_MARKER`                                                  | Detect tagged values                                     |
