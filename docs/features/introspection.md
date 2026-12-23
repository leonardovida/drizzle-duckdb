---
layout: default
title: Introspection
parent: Features
nav_order: 2
---

# Schema Introspection

Generate Drizzle schema definitions from an existing DuckDB database using the introspection CLI or programmatic API.

## CLI Usage

```bash
bunx duckdb-introspect --url ./my-database.duckdb --out ./drizzle/schema.ts
```

### Options

| Option                                | Description                                                                                                                        | Default                             |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `--url`                               | DuckDB database path (`:memory:`, `./file.duckdb`, `md:`). A local file must already exist and is opened read-only                 | Required                            |
| `--database`, `--db`                  | Database/catalog to introspect                                                                                                     | Current database                    |
| `--all-databases`                     | Introspect all attached databases                                                                                                  | `false`                             |
| `--bigint-mode`                       | Output mode for `BIGINT` columns: `bigint` (exact) or `number` (may round past `Number.MAX_SAFE_INTEGER`)                          | `bigint`                            |
| `--schema`, `--schemas`               | Comma-separated schema names, such as `--schema main,analytics`. Repeatable, and repeated values are merged                        | All non-system schemas              |
| `--out`, `--outFile`                  | Output file path                                                                                                                   | `./drizzle/schema.ts`               |
| `--json`, `--out-json`, `--outJson`   | Also write table metadata as JSON to this path                                                                                     | Not written                         |
| `--include-views`, `--includeViews`   | Include views in generated schema                                                                                                  | `false`                             |
| `--use-pg-time`                       | Use pg-core `timestamp`/`date`/`time` instead of DuckDB helpers                                                                    | `false`                             |
| `--import-base`                       | Custom import path for DuckDB column helpers                                                                                       | `@duckdbfan/drizzle-duckdb/helpers` |
| `--ducklake-catalog`                  | DuckLake catalog value after the `ducklake:` prefix. Required when any `--ducklake-*` flag is used                                 | None                                |
| `--ducklake-alias`                    | Alias for the attached DuckLake database                                                                                           | `ducklake`                          |
| `--ducklake-no-use`                   | Do not run `USE` after attach                                                                                                      | Runs `USE`                          |
| `--ducklake-install`                  | Run `INSTALL ducklake` before attach                                                                                               | `false`                             |
| `--ducklake-load`                     | Run `LOAD ducklake` before attach                                                                                                  | `false`                             |
| `--ducklake-data-path`                | Data path for DuckLake table storage                                                                                               | None                                |
| `--ducklake-read-only`                | Attach DuckLake read-only                                                                                                          | `false`                             |
| `--ducklake-create-if-not-exists`     | Create the catalog if it does not exist                                                                                            | `false`                             |
| `--ducklake-override-data-path`       | Override the data path of an existing catalog                                                                                      | `false`                             |
| `--ducklake-data-inlining-row-limit`  | Inline row limit for data storage. Must be a non-negative integer                                                                  | None                                |
| `--ducklake-encrypted`                | Enable encryption for the metadata catalog                                                                                         | `false`                             |
| `--ducklake-metadata-catalog`         | Override the metadata catalog name                                                                                                 | None                                |
| `--ducklake-meta-parameter KEY=VALUE` | Pass `META_<KEY> 'VALUE'` to the metadata catalog, for example `type=duckdb`. Repeatable                                           | None                                |
| `--ducklake-meta-parameter-name`      | Removed, because DuckLake has no `META_PARAMETER_NAME` option. The CLI exits with code 2 and points to `--ducklake-meta-parameter` | None                                |
| `--help`, `-h`                        | Print help and exit                                                                                                                |                                     |

To pass metadata catalog options such as `META_TYPE`, use `--ducklake-meta-parameter type=duckdb`. It maps to `ducklake.attachOptions.metaParameters` in the programmatic API.

Value options accept either `--flag value` or `--flag=value`. `--help` prints the help text and exits with code 0 even when other arguments are invalid.

The CLI exits with code 2 on invalid usage: a missing `--url` (which also prints the help text), a flag without its value, a value given to a flag that takes none (such as `--include-views=true`), a `--schema` value with no schema names, an unknown option, a stray positional argument, or an invalid `--ducklake-data-inlining-row-limit`. Other failures exit with code 1.

When `--url` names a local file that does not exist, the CLI exits with code 1 without creating the file or writing any output. DuckDB would otherwise create an empty database, so a mistyped path would replace the schema file with an empty module. `:memory:` and URLs with a scheme, such as `md:` or `motherduck:`, are not checked.

Before writing anything, the CLI checks that the `--database` and every `--schema` exist. If one is missing it exits with code 1, names the missing database or schema and lists the available ones, and leaves the output file untouched. A schema that exists but has no tables still writes an empty module and prints a warning.

Keep `--out` and `--json` separate from each other, the database file and the
local DuckLake catalog. The CLI rejects conflicting paths, including links
to the same existing file, with exit code 2.

### Examples

**Local database:**

```bash
bunx duckdb-introspect --url ./analytics.duckdb --out ./src/schema.ts
```

**Specific schemas:**

```bash
bunx duckdb-introspect --url ./db.duckdb --schema public,analytics --out ./schema.ts
```

**Include views:**

```bash
bunx duckdb-introspect --url ./db.duckdb --include-views --out ./schema.ts
```

**MotherDuck:**

```bash
MOTHERDUCK_TOKEN=your_token bunx duckdb-introspect --url md: --database my_cloud_db --out ./schema.ts
```

The CLI automatically uses `MOTHERDUCK_TOKEN` from the environment for `md:` URLs.

## Database Filtering

By default, introspection only returns tables from the **current database**. This prevents accidentally including tables from all attached databases in MotherDuck workspaces.

For an attached Iceberg database on MotherDuck, a single column named `__` can mean the catalog deferred loading column metadata. Attach the database with [`table_resolution 'eager'`](https://motherduck.com/docs/integrations/file-formats/apache-iceberg/#tables-that-show-a-__-column) before generating a schema. This loads each table's columns when listing the catalog.

### Default Behavior

When you connect to DuckDB or MotherDuck, the introspector uses `SELECT current_database()` to determine which database to introspect. This means:

- **Local DuckDB**: Introspects tables in the connected database file
- **MotherDuck**: Introspects only your current database, not shared databases like `sample_data`

### Specifying a Database

Use `--database` (or `--db`) to introspect a specific database:

```bash
# Introspect a specific MotherDuck database
MOTHERDUCK_TOKEN=xxx bunx duckdb-introspect --url md: --database my_analytics_db --out ./schema.ts

# Introspect a specific database with schema filter
MOTHERDUCK_TOKEN=xxx bunx duckdb-introspect --url md: --database my_db --schema main,public --out ./schema.ts
```

### Introspecting All Databases

Use `--all-databases` to introspect tables from all attached databases (use with caution):

```bash
bunx duckdb-introspect --url md: --all-databases --out ./schema.ts
```

`--all-databases` skips the connection-local `temp` catalog and DuckDB's `system` catalog.

### Tables Outside the Current Database

The generated schema does not encode the database (catalog). `pgSchema("main")` produces `"main"."orders"`, which DuckDB resolves against the connection's current database. Tables introspected with `--database` set to another database, or from other databases with `--all-databases`, only work after the connection runs `USE <database>`. The generated file flags this with a header comment and a `/* database: "..." */` comment above each affected table. Tables from different databases that share a schema name also share one `pgSchema()` object, so a single connection can only query one of those databases at a time. Introspect each database into its own file when you need several.

## Programmatic API

```typescript
import { DuckDBInstance } from '@duckdb/node-api';
import { drizzle, introspect } from '@duckdbfan/drizzle-duckdb';

const instance = await DuckDBInstance.create('./my-database.duckdb');
const connection = await instance.connect();
const db = drizzle(connection);

const result = await introspect(db, {
  schemas: ['public', 'analytics'],
  includeViews: true,
});

console.log(result.files.schemaTs);

connection.closeSync();
```

### Options

```typescript
interface IntrospectOptions {
  // Database/catalog to introspect (default: current database)
  database?: string;

  // BIGINT output mode (default: bigint, preserves every digit)
  bigintMode?: 'bigint' | 'number';

  // When true, introspects all attached databases (default: false)
  allDatabases?: boolean;

  // Schemas to introspect (default: all non-system schemas)
  schemas?: string[];

  // Include views in output (default: false)
  includeViews?: boolean;

  // Use DuckDB timestamp helpers instead of pg-core (default: true)
  useCustomTimeTypes?: boolean;

  // Use duckDbJson for JSON columns (default: true)
  mapJsonAsDuckDbJson?: boolean;

  // Custom import path for helpers (default: '@duckdbfan/drizzle-duckdb/helpers')
  importBasePath?: string;
}
```

### Return Value

```typescript
interface IntrospectResult {
  files: {
    // Generated TypeScript schema file content
    schemaTs: string;

    // Structured metadata about tables, columns, constraints.
    // Each table may include the `database` (catalog) that owns it.
    metaJson: IntrospectedTable[];
  };
}
```

## Generated Schema Format

The introspector generates Drizzle schema files with:

1. **Imports** from `drizzle-orm`, `drizzle-orm/pg-core`, and DuckDB helpers
2. **Schema declarations** for each database schema. A schema named `public` is declared as `new PgSchema("public", undefined)`, because `pgSchema("public")` throws and an unqualified `pgTable()` would resolve against DuckDB's `main` schema
3. **Table definitions** with columns, primary keys, unique constraints and foreign keys
4. **View definitions** (with `--include-views`) as `schema.view(name, { ...columns }).existing()`, which Drizzle treats as read-only and drizzle-kit does not try to create
5. **Comments** for CHECK constraints and `CREATE INDEX` indexes, which are not emitted as Drizzle config

Table variables use the camelCased table name. They are renamed only on a collision: a table name shared across schemas gets a schema prefix (and a database prefix with `--all-databases`), a name that is a JavaScript reserved word or matches an imported helper gets a `Table` suffix, and any remaining clash gets a number suffix.

### Example Output

Given this DuckDB schema:

```sql
CREATE SCHEMA analytics;

CREATE TABLE analytics.events (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  properties JSON,
  tags TEXT[],
  created_at TIMESTAMP DEFAULT current_timestamp
);

CREATE TABLE analytics.users (
  id INTEGER PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  metadata STRUCT(plan TEXT, active BOOLEAN)
);
```

The introspector generates this file (verbatim output of `duckdb-introspect --url ./analytics.duckdb`, before any formatter runs):

<!-- prettier-ignore -->
```typescript
import { sql } from 'drizzle-orm';
import { integer, pgSchema, primaryKey, unique, varchar } from 'drizzle-orm/pg-core';
import { duckDbJson, duckDbList, duckDbStruct, duckDbTimestamp } from '@duckdbfan/drizzle-duckdb/helpers';

export const analyticsSchema = pgSchema("analytics");

export const events = analyticsSchema.table("events", {
  id: integer("id").notNull(),
  name: varchar("name").notNull(),
  properties: duckDbJson("properties"),
  tags: duckDbList<string | null>("tags", "VARCHAR"),
  createdAt: duckDbTimestamp("created_at").default(sql`current_timestamp`),
}, (t) => [
  primaryKey({ columns: [t.id], name: "events_id_pkey" }),
]);

export const users = analyticsSchema.table("users", {
  id: integer("id").notNull(),
  email: varchar("email").notNull(),
  metadata: duckDbStruct<{ "plan": string | null; "active": boolean | null }>("metadata", { "plan": "VARCHAR", "active": "BOOLEAN" }),
}, (t) => [
  primaryKey({ columns: [t.id], name: "users_id_pkey" }),
  unique("users_email_key").on(t.email),
]);
```

Things to note in the output:

- DuckDB reports `TEXT` as `VARCHAR` and drops the `VARCHAR(255)` length, so both columns become `varchar()`.
- Primary keys become `primaryKey()` entries in the table callback, and a single-column `UNIQUE` becomes `unique(name).on(t.col)`.
- DuckDB timestamp helpers get ``.default(sql`current_timestamp`)``. With `--use-pg-time` the column becomes `timestamp(...).defaultNow()`.
- Literal defaults become `.default(value)`. Other defaults, such as `gen_random_uuid()`, `current_date` or `nextval('seq')`, become ``.default(sql`...`)``, so the column is optional in `$inferInsert`.
- Generated columns (`GENERATED ALWAYS AS (...)`) become ``.generatedAlwaysAs(sql`...`)``. Drizzle leaves them out of inserts, which DuckDB requires. If the table's `CREATE TABLE` text cannot be read, the introspector cannot tell a generated column from a default, so it keeps the expression as a `/* default: ... */` comment.

## Type Mappings

### Numeric Types

| DuckDB Type                         | Drizzle Builder                       |
| ----------------------------------- | ------------------------------------- |
| `TINYINT`, `SMALLINT`, `INTEGER`    | `integer()`                           |
| `UTINYINT`, `USMALLINT`, `UINTEGER` | `integer()`                           |
| `BIGINT`                            | `bigint({ mode: 'bigint' })`          |
| `UBIGINT`, `HUGEINT`, `UHUGEINT`    | `bigint({ mode: 'bigint' })`          |
| `FLOAT`, `REAL`, `FLOAT4`           | `real()`                              |
| `DOUBLE`                            | `doublePrecision()`                   |
| `DECIMAL(p,s)`                      | `numeric({ precision: p, scale: s })` |

DuckDB returns the unsigned 8, 16 and 32-bit types as JS numbers, so they use `integer()` even though `UINTEGER` values go past the Postgres `int4` range. `BIGINT`, `UBIGINT`, `HUGEINT` and `UHUGEINT` use bigint mode to keep every digit. Regenerating an existing schema changes ordinary BIGINT fields from `number` to `bigint`. Set `bigintMode: 'number'` or pass `--bigint-mode number` to retain the previous mapping, accepting rounding beyond `Number.MAX_SAFE_INTEGER`.

An explicit `database` takes precedence over `allDatabases`. Introspection pins a pooled connection inside a transaction, so all metadata comes from one catalog snapshot. It combines table, column, constraint, index and DDL metadata in one query. Generated list, fixed array, map and struct helpers include TypeScript element and field types with nullable nested values. Nested DECIMAL types allow `number | string` to match the configured precision policy.

Generated MAP helpers opt into `{ mode: 'object' }` so their `Record<string, T>` type matches the decoded value and insertion shape. Handwritten `duckDbMap` helpers retain native key/value entry arrays unless you opt into this mode. Regenerating a schema therefore changes its MAP read shape to an object.

### String and Other Scalar Types

| DuckDB Type             | Drizzle Builder                 |
| ----------------------- | ------------------------------- |
| `VARCHAR` (also `TEXT`) | `varchar()`                     |
| `CHAR(n)`               | `char({ length: n })`           |
| `BOOLEAN`               | `boolean()`                     |
| `UUID`                  | `uuid()`                        |
| `ENUM(...)`             | `text()` with a comment         |
| `UNION(...)`            | `duckDbUnion<{ tag, value }>()` |

DuckDB stores `TEXT` and `STRING` columns as `VARCHAR` and does not keep a `VARCHAR(n)` length, so they come back as `varchar()` without a length.

### Date/Time Types

| DuckDB Type                                   | Drizzle Builder                                                     | With `--use-pg-time`                |
| --------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------- |
| `TIMESTAMP`                                   | `duckDbTimestamp()`                                                 | `timestamp()`                       |
| `TIMESTAMP WITH TIME ZONE`                    | `duckDbTimestamp({ withTimezone: true })`                           | `timestamp({ withTimezone: true })` |
| `TIMESTAMP_S`, `TIMESTAMP_MS`, `TIMESTAMP_NS` | `duckDbTimestamp({ duckDbType: '...' })`                            | same                                |
| `TIMESTAMPTZ_NS`                              | `duckDbTimestamp({ duckDbType: 'TIMESTAMPTZ_NS', mode: 'string' })` | same                                |
| `DATE`                                        | `duckDbDate()`                                                      | `date()`                            |
| `TIME`                                        | `duckDbTime()`                                                      | `time()`                            |
| `TIME WITH TIME ZONE`                         | `duckDbTime({ withTimezone: true })`                                | same                                |
| `TIME_NS`                                     | `duckDbTime({ duckDbType: 'TIME_NS' })`                             | same                                |

### DuckDB-Specific Types

| DuckDB Type       | Drizzle Builder                                                                       |
| ----------------- | ------------------------------------------------------------------------------------- |
| `type[]` (list)   | `duckDbList<T \| null>('name', 'TYPE')`                                               |
| `VARIANT`         | `duckDbVariant('name')` with an unknown value type                                    |
| `type[n]` (array) | `duckDbArray<T \| null>('name', 'TYPE', n)`                                           |
| `STRUCT(...)`     | `duckDbStruct<...>('name', { ... })`                                                  |
| `MAP(K, V)`       | `duckDbMap<Record<string, T \| null>>('name', 'V', { mode: 'object', keyType: 'K' })` |
| `JSON`            | `duckDbJson('name')`                                                                  |
| `BLOB`            | `duckDbBlob('name')`                                                                  |
| `INET`            | `duckDbInet('name')`                                                                  |
| `INTERVAL`        | `duckDbInterval('name')`                                                              |

The generated `duckDbMap` includes `{ mode: 'object' }` and the value type. A non-string key type also emits `keyType`, for example `duckDbMap<Record<string, string | null>>("counts", "VARCHAR", { mode: 'object', keyType: "INTEGER" })`. String keys (`VARCHAR`) leave out `keyType` because `VARCHAR` is the default.

DuckDB returns a `UNION` value as an object such as `{ tag: "num", value: 1 }`, so the generated column type is a union of one `{ tag; value }` shape per member. `duckDbUnion` writes the same shape back with `union_value()`, so inserts and updates accept it too.

Unrecognized types, such as `BIT`, `BIGNUM`, `VARIANT` and `GEOMETRY`, fall back to `text().$type<unknown>()` with a `/* unsupported DuckDB type: ... */` comment. DuckDB returns these values as buffers, bigints, numbers or objects rather than strings, so the column is typed `unknown`.

## Constraints

The introspector captures:

- **Primary keys**: single and composite
- **Foreign keys**: with referenced table and columns
- **Unique constraints**: single column and multi-column

CHECK constraints and indexes created with `CREATE INDEX` are not emitted as `check()`, `index()` or `uniqueIndex()` config. Each one is listed in a comment above its table, for example `/* check "users_age_check" (not emitted): CHECK((age > 0)) */`, so you can add it by hand if you use drizzle-kit.

## Workflow Example

1. **Create database and tables** in DuckDB
2. **Run introspection** to generate schema
3. **Review and adjust** the generated file
4. **Import in your app** for type-safe queries

```bash
# Generate schema
bunx duckdb-introspect --url ./app.duckdb --out ./src/db/schema.ts
```

```typescript
// src/db/index.ts
import { DuckDBInstance } from '@duckdb/node-api';
import { drizzle } from '@duckdbfan/drizzle-duckdb';

const instance = await DuckDBInstance.create('./app.duckdb');
const connection = await instance.connect();

export const db = drizzle(connection);
// Query the generated tables, for example db.select().from(users)
```
