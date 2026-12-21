---
layout: default
title: Architecture
parent: Reference
nav_order: 6
---

# Architecture Map

A short map of the source tree for contributors.

## Entry Points and Runtime Modes

- `src/driver.ts`: `drizzle(...)` factory with five overloads. The connection-string and `{ connection }` forms get a shared `DuckDBInstance` for the path through `DuckDBInstance.fromCache()` and create either one connection (`pool: false`) or a pool from `createDuckDBConnectionPool()`. The client forms wrap an existing connection or pool, and wrap a raw `pg.Pool` with `createPgDuckConnectionPool()`. Rejects the `schema` and `casing` options that drizzle-orm 1.0 removed. Builds `DuckDBDatabase` on drizzle-orm's `PgAsyncDatabase`, which adds `executeBatches`, `executeBatchesRaw`, `executeArrow`, `close()`, `$client` and `$instance`.
- `src/pool.ts`: connection pool that opens connections with `DuckDBConnection.create(instance)` and hands them out with `acquire()` and `release()`, an acquire timeout, a cap on waiting requests, and recycling via `maxLifetimeMs` and `idleTimeoutMs`. Idle connections are reused newest first. Waiting requests are served in arrival order. Also defines the MotherDuck size presets.
- `src/pgduck.ts`: adapter types and `createPgDuckConnectionPool()` for Postgres wire clients connected to pg_duckdb.

## Drizzle Integration Points

- `src/dialect.ts`: `DuckDBDialect` extends `PgDialect`. Installs the DuckDB codecs and result mappers, rewrites the lateral joins of relational queries to build nested rows with `struct_pack` and `list` from positional column names, aggregating ordered many relations by a `row_number()` ordinal, tracks savepoint support per instance, and runs every generated query through the AST transformer in `sqlToQuery()`. `migrate()` retries on write-write conflicts and uses a plain journal table when DuckLake is the current catalog.
- `src/codecs.ts`: DuckDB codecs for drizzle-orm 1.0. They decode column values, reject `PgJson` and `PgJsonb` parameters, record which parameters bind to array columns, and cast `numeric()` columns to text inside nested relations.
- `src/migrator.ts`: `migrate()`, which queues calls on the same database file or client before calling the dialect.
- `src/instance-keys.ts`: records which database path each shared DuckDB instance points at, so `migrate()` can queue per database.
- `src/session.ts`: `DuckDBSession` extends `PgAsyncSession`, and `DuckDBTransaction` and `DuckDBPreparedQuery` extend `PgAsyncTransaction` and `PgAsyncPreparedQuery`. Pins one pooled connection per transaction, probes savepoint support for nested transactions on pg_duckdb clients (DuckDB connections have none), checks string parameters for Postgres array literals, keeps `numeric()` columns as exact DECIMAL strings, and wires streaming, columnar fetch into `DuckDBPreparedQuery`. Each query is prepared for one run.
- `src/select-builder.ts`: DuckDB select builder used by `db.select()`. Aliases duplicate column names and exposes subquery, CTE and view fields qualified by their alias.

## Client and Value Conversion

- `src/client.ts`: parameter preparation, value conversion to `@duckdb/node-api` values with explicit bind types, materialized execution with a per-column result converter, streaming (`executeInBatches`, `executeInBatchesRaw`) with a per-connection streaming marker, the columnar path behind `executeArrow`, column name deduplication, and connection cleanup that interrupts running queries.
- `src/sql/chunk-reader.ts` converts vectors directly to positional rows, objects or column arrays. Materialized reads access chunks by index as needed. Streams fetch the next chunk on demand. Exact decimals use the scaled integer when the client exposes it and preserve the declared scale.
- `src/value-wrappers*.ts`: wrappers for list, array, struct, map, JSON, blob and timestamp values, and the list item type inference used for binding.

## DuckDB Types, Helpers, and Rewriting

- `src/columns.ts`: DuckDB column helpers (`duckDbList`, `duckDbArray`, `duckDbMap`, `duckDbStruct`, `duckDbJson`, `duckDbTimestamp` and others), literal builders, and the array predicate helpers. `src/operators.ts` re-exports those predicates as `arrayHasAll`, `arrayHasAny` and `arrayContainedBy`.
- `src/olap.ts`: numeric aggregates, window helpers, Lance search helpers and the `olap()` builder.
- `src/motherduck.ts`: MotherDuck table function and session identity helpers.
- `src/jev.ts` and `src/prompt.ts`: MotherDuck `prompt_jev` and `prompt` builders. Both inline settings as constants through `src/sql-constants.ts`.
- `src/file-readers.ts`: exports the file scan helpers of `src/motherduck.ts` as `readParquet`, `readCsv`, `readJson` and `readAvro`.
- `src/ducklake.ts`: DuckLake attach, pool setup and the compaction helper.
- `src/sql/ast-transformer.ts` loads the PostgreSQL grammar of `node-sql-parser` on the first structural rewrite. When only first-dimension array bounds need rewriting, `src/sql/array-bounds-text.ts` replaces the calls in place. Structural rewrites use the visitors in `src/sql/visitors/` for bounds, join qualification, `generate_series` aliases and `WITH` clauses in set operations. The driver checks that the printed SQL preserves literals, parameters and quoted identifiers. Native array operators pass through unchanged.
- `src/sql/result-mapper.ts`: maps result rows into Drizzle's nested selection shape.

## Introspection and CLI

- `src/introspect.ts` and `src/bin/duckdb-introspect.ts`: read `information_schema` and `duckdb_*` tables to emit `schema.ts` plus JSON metadata. Generated columns are found in the `CREATE TABLE` text from `duckdb_tables()`. The CLI checks that the requested database and schemas exist before it writes. Argument parsing lives in `src/bin/duckdb-introspect-args.ts`.

## Examples and Perf Harness

- `example/`: runnable examples.
- `test/perf/`, `scripts/run-perf.ts`, `scripts/compare-perf.ts`: Vitest bench suites covering builder paths, streaming, columnar fetch, prepared reuse and pooled mode, plus scripts that record and compare results.
