#!/usr/bin/env node
import { DuckDBInstance } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { closeClientConnection, closeDuckDbInstance } from '../client.ts';
import type { DuckDBDatabase } from '../driver.ts';
import { drizzle } from '../index.ts';
import {
  configureDuckLake,
  isDuckDbFileCatalog,
  resolveLocalCatalogPath,
} from '../ducklake.ts';
import { introspect } from '../introspect.ts';
import {
  CliUsageError,
  isLocalDatabasePath,
  parseArgs,
  type CliOptions,
} from './duckdb-introspect-args.ts';

function printHelp(): void {
  console.log(`duckdb-introspect

Usage:
  bun x duckdb-introspect --url <duckdb path|md:> [--schema my_schema] [--out ./drizzle/schema.ts]

Value options accept either --flag value or --flag=value.

Options:
  --url            DuckDB database path (e.g. :memory:, ./local.duckdb, md:).
                   A local file must already exist. It is never created.
  --database, --db Database/catalog to introspect (default: current database)
  --all-databases  Introspect all attached databases (not just current)
  --bigint-mode    bigint (default, exact) or number (may round large values)
  --schema, --schemas
                   Comma separated schema list (defaults to all non-system schemas).
                   Repeat the flag to add more schemas
  --out, --outFile Output file (default: ./drizzle/schema.ts)
  --json, --out-json, --outJson
                   Optional JSON metadata output file (e.g. ./drizzle/schema.meta.json)
  --include-views, --includeViews
                   Include views in the generated schema
  --use-pg-time    Use pg-core timestamp/date/time instead of DuckDB custom helpers
  --import-base    Override import path for duckdb helpers (default: @duckdbfan/drizzle-duckdb/helpers)
  --help, -h       Show this help
  --ducklake-catalog           DuckLake catalog value after the ducklake: prefix
  --ducklake-alias             Alias for attached DuckLake database
  --ducklake-no-use            Do not run USE after attach
  --ducklake-install           Run INSTALL ducklake before attach
  --ducklake-load              Run LOAD ducklake before attach
  --ducklake-data-path         Data path for DuckLake table storage
  --ducklake-read-only         Attach DuckLake in read-only mode
  --ducklake-create-if-not-exists  Create catalog if it does not exist
  --ducklake-override-data-path    Override data path for existing catalog
  --ducklake-data-inlining-row-limit  Inline row limit for data storage
  --ducklake-encrypted         Enable encryption for the metadata catalog
  --ducklake-metadata-catalog  Override metadata catalog name
  --ducklake-meta-parameter KEY=VALUE  Pass META_<KEY> to the metadata catalog (repeatable)

Database Filtering:
  By default, only tables from the current database are introspected. This prevents
  returning tables from all attached databases in MotherDuck workspaces.

  Use --database to specify a different database, or --all-databases to introspect
  all attached databases.

Examples:
  # Local DuckDB file
  bun x duckdb-introspect --url ./my-database.duckdb --out ./schema.ts

  # MotherDuck (requires MOTHERDUCK_TOKEN env var)
  MOTHERDUCK_TOKEN=xxx bun x duckdb-introspect --url md: --database my_cloud_db --out ./schema.ts

  # DuckLake local catalog with data path
  bun x duckdb-introspect --url :memory: --ducklake-catalog ./ducklake.duckdb \\
    --ducklake-data-path ./ducklake-data --out ./schema.ts

  # DuckLake on MotherDuck
  MOTHERDUCK_TOKEN=xxx bun x duckdb-introspect --url md: \\
    --ducklake-catalog md:__ducklake_metadata_my_db --out ./schema.ts
`);
}

/**
 * Fails before anything is written when --database or --schema names a
 * database or schema that does not exist, so a typo cannot replace an
 * existing schema file with an empty one.
 */
async function checkTargetsExist(
  db: DuckDBDatabase,
  options: CliOptions
): Promise<void> {
  const rows = await db.execute<{ catalog_name: string; schema_name: string }>(
    sql`SELECT catalog_name, schema_name FROM information_schema.schemata`
  );
  const databases = [...new Set(rows.map((row) => row.catalog_name))];
  // DuckDB's own catalogs, which introspection never targets.
  const userDatabases = databases.filter(
    (name) => name !== 'system' && name !== 'temp'
  );

  let database: string | undefined;
  if (options.database !== undefined || !options.allDatabases) {
    if (options.database) {
      database = options.database;
    } else {
      const current = await db.execute<{ name: string }>(
        sql`SELECT current_database() AS name`
      );
      database = current[0]?.name;
    }
    if (database !== undefined && !databases.includes(database)) {
      throw new Error(
        `Database ${JSON.stringify(database)} not found. Attached databases: ${formatNames(userDatabases)}`
      );
    }
  }

  if (options.schemas?.length) {
    const available = [
      ...new Set(
        rows
          .filter(
            (row) => database === undefined || row.catalog_name === database
          )
          .map((row) => row.schema_name)
      ),
    ];
    const missing = options.schemas.filter(
      (schema) => !available.includes(schema)
    );
    if (missing.length) {
      const where =
        database === undefined
          ? 'any attached database'
          : `database ${JSON.stringify(database)}`;
      throw new Error(
        `Schema ${formatNames(missing)} not found in ${where}. Available schemas: ${formatNames(available)}`
      );
    }
  }
}

function formatNames(names: string[]): string {
  return names.length
    ? names.map((name) => JSON.stringify(name)).join(', ')
    : '(none)';
}

// Paths alone miss hard links, symlinks and case variants on a local disk.
// Check both outputs before opening the catalog or truncating either file.
function sameFile(left: string, right: string): boolean {
  if (path.resolve(left) === path.resolve(right)) return true;
  const a = statSync(left, { bigint: true, throwIfNoEntry: false });
  if (!a) return false;
  const b = statSync(right, { bigint: true, throwIfNoEntry: false });
  return !!b && a.dev === b.dev && a.ino === b.ino;
}

function checkOutputPaths(options: CliOptions): void {
  const { outFile, outMeta, url, ducklake } = options;
  if (outMeta && sameFile(outFile, outMeta)) {
    throw new CliUsageError('--out and --json must name different files.');
  }
  const inputs: string[] = [];
  if (url && isLocalDatabasePath(url)) inputs.push(url);
  else if (url && isDuckDbFileCatalog(url) && !url.startsWith(':memory:')) {
    inputs.push(resolveLocalCatalogPath(url));
  }
  if (ducklake && isDuckDbFileCatalog(ducklake.catalog)) {
    const catalog = resolveLocalCatalogPath(ducklake.catalog);
    if (catalog !== ':memory:') inputs.push(catalog);
  }
  for (const [flag, file] of [
    ['--out', outFile],
    ['--json', outMeta],
  ] as const) {
    if (!file) continue;
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      throw new CliUsageError(`${flag} must name a file, not a directory.`);
    }
    if (inputs.some((input) => sameFile(input, file))) {
      throw new CliUsageError(
        `${flag} must not overwrite the database or DuckLake catalog.`
      );
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  if (!options.url) {
    printHelp();
    throw new CliUsageError('Missing required --url');
  }

  // DuckDB creates a missing file, so a mistyped path would otherwise
  // replace the output with an empty schema and leave a stray database.
  if (isLocalDatabasePath(options.url) && !existsSync(options.url)) {
    throw new Error(
      `Database file ${JSON.stringify(path.resolve(options.url))} does not exist. duckdb-introspect does not create databases. Check the --url path.`
    );
  }

  checkOutputPaths(options);
  let instanceOptions: Record<string, string> | undefined;
  if (options.url.startsWith('md:') && process.env.MOTHERDUCK_TOKEN) {
    instanceOptions = { motherduck_token: process.env.MOTHERDUCK_TOKEN };
  } else if (isLocalDatabasePath(options.url) && !options.ducklake) {
    // Works on write-protected files and next to other readers. Attaching a
    // DuckLake catalog can need write access.
    instanceOptions = { access_mode: 'READ_ONLY' };
  }

  const instance = await DuckDBInstance.create(options.url, instanceOptions);
  const connection = await instance.connect();
  const db = drizzle(connection);

  try {
    if (options.ducklake) {
      await configureDuckLake(connection, options.ducklake);
    }

    await checkTargetsExist(db, options);

    const result = await introspect(db, {
      database: options.database,
      bigintMode: options.bigintMode,
      allDatabases: options.allDatabases,
      schemas: options.schemas,
      includeViews: options.includeViews,
      useCustomTimeTypes: options.useCustomTimeTypes,
      importBasePath: options.importBasePath,
    });

    await mkdir(path.dirname(options.outFile), { recursive: true });
    if (options.outMeta) {
      await mkdir(path.dirname(options.outMeta), { recursive: true });
    }
    // The attach or mkdir calls can create paths that did not exist above.
    checkOutputPaths(options);
    const metaExisted = options.outMeta && existsSync(options.outMeta);
    await writeFile(options.outFile, result.files.schemaTs, 'utf8');
    if (options.outMeta) {
      await writeFile(
        options.outMeta,
        JSON.stringify(result.files.metaJson, null, 2),
        // A newly created schema can also make its alias appear. Never
        // truncate that file via a second name on a case-insensitive disk.
        { encoding: 'utf8', flag: metaExisted ? 'w' : 'wx' }
      );
    }

    if (!result.files.metaJson.length) {
      console.warn('Warning: no tables matched, so the schema is empty.');
    }
    console.log(`Wrote schema to ${options.outFile}`);
    if (options.outMeta) {
      console.log(`Wrote metadata to ${options.outMeta}`);
    }
  } finally {
    await closeClientConnection(connection);
    await closeDuckDbInstance(instance);
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    if (err instanceof CliUsageError) {
      console.error('Run duckdb-introspect --help to see available options.');
      process.exit(2);
    }
    process.exit(1);
  });
