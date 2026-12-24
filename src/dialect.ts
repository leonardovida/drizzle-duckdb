import { entityKind, is } from 'drizzle-orm/entity';
import type { MigrationConfig, MigrationMeta } from 'drizzle-orm/migrator';
import {
  PgArray,
  PgDate,
  PgDateString,
  PgDialect,
  PgJson,
  PgJsonb,
  PgNumeric,
  PgTime,
  PgTimestamp,
  PgTimestampString,
  PgUUID,
  type PgColumn,
  type PgTable,
} from 'drizzle-orm/pg-core';
import {
  Column,
  Param,
  sql,
  SQL,
  Subquery,
  type DriverValueEncoder,
  type QueryTypingsValue,
} from 'drizzle-orm';
import type { BuildRelationalQueryResult } from 'drizzle-orm/relations';
import {
  StringChunk,
  type QueryWithTypings,
  type SQLChunk,
} from 'drizzle-orm/sql/sql';

import { formatLiteral } from './columns.ts';
import { normalizeMigrationConfig } from './migration-config.ts';
import { transformSQL } from './sql/ast-transformer.ts';
import { inlineCount } from './sql/inline-count.ts';
import { castParams } from './sql/cast-params.ts';
import {
  arrayItemColumn,
  arraySuffix,
  pgArrayItemType,
} from './array-types.ts';
import type { RelationalSelectionItem } from './sql/result-mapper.ts';
import { plainText } from './value-wrappers-core.ts';

const enum SavepointSupport {
  Unknown = 0,
  Yes = 1,
  No = 2,
}

const PG_JSON_UNSUPPORTED_MESSAGE =
  "Pg JSON/JSONB columns are not supported in DuckDB. Replace them with duckDbJson() to use DuckDB's native JSON type.";

/**
 * Query typing for params bound to a non-array column. DuckDB sessions never
 * coerce these params from Postgres array literal strings.
 * @internal
 */
export const DUCKDB_SCALAR_COLUMN_TYPING =
  'duckdb:scalar' as unknown as QueryTypingsValue;

/**
 * Root selections of relational queries (`db.query`), keyed first by the
 * built SQL and then by the Query that sqlToQuery() renders from it. Drizzle
 * calls both dialect methods before it prepares the query, and the session
 * reads the selection to normalize top-level values.
 */
const relationalSelections = new WeakMap<
  object,
  readonly RelationalSelectionItem[]
>();

/** @internal */
export function relationalSelectionOf(
  query: object
): readonly RelationalSelectionItem[] | undefined {
  return relationalSelections.get(query);
}

/**
 * Query typing for params bound to a pg-core array column, so sessions can
 * bind its empty array as an empty list.
 * @internal
 */
export const DUCKDB_ARRAY_COLUMN_TYPING =
  'duckdb:array' as unknown as QueryTypingsValue;

/** Array typings end in the type to cast the param to, if it needs one. */
export function isArrayTyping(typing: QueryTypingsValue | undefined): boolean {
  return typing?.startsWith(DUCKDB_ARRAY_COLUMN_TYPING) ?? false;
}

function arrayColumnTyping(column: Column): QueryTypingsValue {
  const itemType = pgArrayItemType(column);
  return (
    itemType
      ? `${DUCKDB_ARRAY_COLUMN_TYPING}:${itemType}${arraySuffix(column)}`
      : DUCKDB_ARRAY_COLUMN_TYPING
  ) as QueryTypingsValue;
}

/** The type to cast a built param to, from its typing or its placeholder. */
function paramCastType(
  param: unknown,
  typing: QueryTypingsValue | undefined
): string | undefined {
  const array =
    is(param, Param) && is(param.encoder, PgArray)
      ? arrayColumnTyping(param.encoder)
      : typing;
  return isArrayTyping(array)
    ? array!.slice(DUCKDB_ARRAY_COLUMN_TYPING.length + 1) || undefined
    : undefined;
}

const MIGRATION_CONFLICT_MAX_ATTEMPTS = 10;
const MIGRATION_RETRY_BASE_DELAY_MS = 20;
const MIGRATION_RETRY_MAX_DELAY_MS = 1000;

// DuckDB reports optimistic concurrency failures as TransactionContext
// errors, for example "Catalog write-write conflict on create with ..." or
// "Conflict on tuple deletion!".
const TRANSACTION_CONFLICT_PATTERN =
  /write-write conflict|transaction conflict|TransactionContext Error:.*\bconflict\b/i;

function errorMessages(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages;
}

function isDuplicateKeyIndexError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /contains duplicates on indexed column/i.test(error.message)
  );
}

function isTransactionConflictError(error: unknown): boolean {
  return errorMessages(error).some((message) =>
    TRANSACTION_CONFLICT_PATTERN.test(message)
  );
}

function migrationRetryDelayMs(attempt: number): number {
  const backoff = Math.min(
    MIGRATION_RETRY_MAX_DELAY_MS,
    MIGRATION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
  );
  // Jitter keeps two retrying migrators from colliding again in lockstep.
  return backoff / 2 + Math.random() * (backoff / 2);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// DuckDB's nextval() parses its string argument as a qualified name and drops
// escaped "" quotes, so the journal sequence cannot be found for such names.
function assertMigrationJournalName(option: string, name: string): void {
  if (name.includes('"')) {
    throw new Error(
      `Invalid ${option} ${JSON.stringify(name)}: migration journal names cannot contain double quotes (").`
    );
  }
}

/**
 * DuckLake has no sequences, primary keys or indexes, so a journal in a
 * DuckLake catalog is a plain table. pg_duckdb and other clients without
 * duckdb_databases() use the regular journal.
 */
type MigrationSession = {
  execute(query: SQL): PromiseLike<unknown>;
  all<T>(query: SQL): PromiseLike<T[]>;
  transaction<T>(
    callback: (tx: { execute(query: SQL): PromiseLike<unknown> }) => Promise<T>
  ): Promise<T>;
};

async function isDuckLakeCurrentCatalog(
  session: MigrationSession
): Promise<boolean> {
  try {
    const [row] = await session.all<{ type: string }>(
      sql`select type from duckdb_databases() where database_name = current_database()`
    );
    return row?.type === 'ducklake';
  } catch {
    return false;
  }
}

// Drizzle's relational builder emits Postgres JSON functions. DuckDB names
// them differently, so rewrite the exact template chunks it produces.
// json_group_array is a macro and rejects ORDER BY, so aggregate with list().
const RELATIONAL_JSON_CHUNKS = new Map([
  ['json_build_array(', 'json_array('],
  ['coalesce(json_agg(', 'coalesce(to_json(list('],
  ["), '[]'::json)", ")), '[]'::json)"],
]);

// DuckDB rejects parameterized LIMIT/OFFSET in correlated subqueries, which
// is how relational queries load nested relations.
const RELATIONAL_LIMIT_CHUNKS = new Set([' limit ', ' offset ']);

// pg-core bigint columns that decode with BigInt(), which also reads text.
const EXACT_BIGINT_COLUMN_TYPES = new Set(['PgBigInt64', 'PgBigSerial64']);

function rewriteRelationalJsonChunks(
  chunks: SQLChunk[],
  exactDecimals = false
): void {
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (is(chunk, StringChunk)) {
      const value = chunk.value.length === 1 ? chunk.value[0] : undefined;
      const replacement =
        value === undefined ? undefined : RELATIONAL_JSON_CHUNKS.get(value);
      const next = chunks[index + 1] as unknown;
      if (replacement) {
        if (value === 'json_build_array(' && is(next, SQL)) {
          // JSON numbers lose DECIMAL digits. numeric() columns read exact
          // text, as in flat selects, and decimalMode 'string' reads every
          // DECIMAL column as text.
          const fields = next.queryChunks.map((item) => {
            if (!is(item, Column)) {
              return item;
            }
            // JSON numbers are doubles, which round 64-bit integers past
            // 2^53. bigint columns in 'bigint' mode read exact text instead.
            const { columnType } = arrayItemColumn(item);
            if (EXACT_BIGINT_COLUMN_TYPES.has(columnType)) {
              return sql`cast(${item} as ${sql.raw(`VARCHAR${arraySuffix(item)}`)})`;
            }
            if (!exactDecimals && !columnType.startsWith('PgNumeric')) {
              return item;
            }
            const originalType = item.getSQLType();
            const exactType = decimalStringType(originalType);
            return exactType === originalType
              ? item
              : sql`cast(${item} as ${sql.raw(exactType)})`;
          });
          next.queryChunks.splice(0, next.queryChunks.length, ...fields);
        }
        chunks[index] = new StringChunk(replacement);
      } else if (value !== undefined && RELATIONAL_LIMIT_CHUNKS.has(value)) {
        chunks[index + 1] = inlineCount(next, value.trim()) as SQLChunk;
      }
    } else if (Array.isArray(chunk)) {
      rewriteRelationalJsonChunks(chunk, exactDecimals);
    } else if (is(chunk, SQL)) {
      rewriteRelationalJsonChunks(chunk.queryChunks, exactDecimals);
    } else if (is(chunk, SQL.Aliased)) {
      rewriteRelationalJsonChunks(chunk.sql.queryChunks, exactDecimals);
    } else if (is(chunk, Subquery)) {
      rewriteRelationalJsonChunks(
        (chunk._.sql as SQL).queryChunks,
        exactDecimals
      );
    }
  }
}

type RelationalSelection = BuildRelationalQueryResult['selection'];

/** Decode an array column item by item. Drizzle also decodes null items. */
function decodeArrayItems(column: Column, value: unknown): unknown {
  return is(column, PgArray) && Array.isArray(value)
    ? value.map((item) =>
        item === null
          ? null
          : decodeArrayItems(column.baseColumn as Column, item)
      )
    : column.mapFromDriverValue(value);
}

/**
 * Relational queries decode their rows in Drizzle, which turns the null items
 * of a numeric array into 'null' and fails on those of a bigint array.
 */
function keepNullArrayItems(selection: RelationalSelection): void {
  for (const item of selection) {
    const { field } = item;
    if (is(field, PgArray)) {
      item.field = new Proxy(field as Column, {
        get: (column, key, receiver) =>
          key === 'mapFromDriverValue'
            ? (value: unknown) => decodeArrayItems(column, value)
            : Reflect.get(column, key, receiver),
      });
    }
    if (item.selection) keepNullArrayItems(item.selection);
  }
}

// Cast DECIMAL leaves before relational JSON serialization. Native nested
// casts retain list/struct/map shape while preserving decimal digits as text.
// Quoted field names and ENUM labels must remain literal catalog text.
function decimalStringType(type: string): string {
  return type.replace(
    /"(?:""|[^"])*"|'(?:''|[^'])*'|\b(?:DECIMAL|NUMERIC)\b(?:\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\))?/gi,
    (token) =>
      token.startsWith('"') || token.startsWith("'") ? token : 'VARCHAR'
  );
}

// SQL members that Drizzle's types hide.
interface InlineRenderer {
  shouldInlineParams: boolean;
  mapInlineParam(
    value: unknown,
    config: { escapeString(value: string): string }
  ): string;
}

const drizzleInlineParam = (SQL.prototype as unknown as InlineRenderer)
  .mapInlineParam;

/**
 * Drizzle inlines a param with its toString(), which drops the brackets of
 * an array, decodes bytes as UTF-8 and prints Infinity as an identifier.
 */
class InlineTextSQL extends SQL {}

(InlineTextSQL.prototype as unknown as InlineRenderer).mapInlineParam =
  function (value, config) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return formatLiteral(value);
    }
    return Array.isArray(value) || value instanceof Uint8Array
      ? config.escapeString(plainText(value))
      : drizzleInlineParam.call(this, value, config);
  };

function withInlineText(query: SQL): SQL {
  const renderer = new InlineTextSQL(query.queryChunks);
  (renderer as unknown as InlineRenderer).shouldInlineParams = (
    query as unknown as InlineRenderer
  ).shouldInlineParams;
  return renderer;
}

export class DuckDBDialect extends PgDialect {
  static readonly [entityKind]: string = 'DuckDBPgDialect';
  // Track savepoint support per-dialect instance to avoid cross-contamination
  // when multiple database connections with different capabilities exist.
  private savepointsSupported: SavepointSupport = SavepointSupport.Unknown;

  constructor(
    private options: ConstructorParameters<typeof PgDialect>[0] & {
      qualifyRawJoinColumns?: boolean;
      decimalMode?: 'number' | 'string';
    } = {}
  ) {
    super(options);
  }

  /**
   * @deprecated Pg JSON/JSONB params now throw while the query is built. This
   * method is a no-op and will be removed in the next major version.
   */
  resetPgJsonFlag(): void {}

  /**
   * @deprecated Pg JSON/JSONB params now throw while the query is built. This
   * method is a no-op and will be removed in the next major version.
   */
  markPgJsonDetected(): void {}

  /**
   * @deprecated Pg JSON/JSONB params now throw while the query is built. This
   * method is a no-op and will be removed in the next major version.
   */
  assertNoPgJsonColumns(): void {}

  // Drizzle passes escapeName unbound, so it must not use `this`. drizzle-orm
  // before 0.45.2 did not escape embedded quotes (GHSA-gpj5-g38j-94v9).
  override escapeName(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * Check if savepoints are known to be unsupported for this dialect instance.
   */
  areSavepointsUnsupported(): boolean {
    return this.savepointsSupported === SavepointSupport.No;
  }

  /**
   * Mark that savepoints are supported for this dialect instance.
   */
  markSavepointsSupported(): void {
    this.savepointsSupported = SavepointSupport.Yes;
  }

  /**
   * Mark that savepoints are not supported for this dialect instance.
   */
  markSavepointsUnsupported(): void {
    this.savepointsSupported = SavepointSupport.No;
  }

  override async migrate(
    migrations: MigrationMeta[],
    session: MigrationSession,
    config: MigrationConfig | string
  ): Promise<void> {
    const migrationConfig = normalizeMigrationConfig(config);
    const migrationsSchema = migrationConfig.migrationsSchema ?? 'drizzle';
    const migrationsTableName =
      migrationConfig.migrationsTable ?? '__drizzle_migrations';
    assertMigrationJournalName('migrationsSchema', migrationsSchema);
    assertMigrationJournalName('migrationsTable', migrationsTableName);

    const migrationsSequence = `${migrationsTableName}_id_seq`;
    const legacySequence = 'migrations_pk_seq';

    // nextval() takes the qualified name as a string literal. Names never
    // contain double quotes (see assertMigrationJournalName).
    const sequenceLiteral =
      `"${migrationsSchema}"."${migrationsSequence}"`.replace(/'/g, "''");
    const migrationTable = sql`${sql.identifier(
      migrationsSchema
    )}.${sql.identifier(migrationsTableName)}`;

    const migrationTableCreate = sql`
      CREATE TABLE IF NOT EXISTS ${migrationTable} (
        id integer PRIMARY KEY default nextval('${sql.raw(sequenceLiteral)}'),
        hash text NOT NULL,
        created_at bigint
      )
    `;

    const isDuckLake = await isDuckLakeCurrentCatalog(session);

    const setupJournal = async () => {
      await session.execute(
        sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(migrationsSchema)}`
      );
      if (isDuckLake) {
        await session.execute(sql`
          CREATE TABLE IF NOT EXISTS ${migrationTable} (
            id integer NOT NULL,
            hash text NOT NULL,
            created_at bigint
          )
        `);
        return;
      }
      await session.execute(
        sql`CREATE SEQUENCE IF NOT EXISTS ${sql.identifier(
          migrationsSchema
        )}.${sql.identifier(migrationsSequence)}`
      );
      if (legacySequence !== migrationsSequence) {
        await session.execute(
          sql`CREATE SEQUENCE IF NOT EXISTS ${sql.identifier(
            migrationsSchema
          )}.${sql.identifier(legacySequence)}`
        );
      }
      await session.execute(migrationTableCreate);

      // Concurrent migrators must not commit the same migration twice.
      // Journals written before this index existed can already hold such
      // duplicates. They still migrate correctly, just without the guard.
      try {
        await session.execute(
          sql`CREATE UNIQUE INDEX IF NOT EXISTS ${sql.identifier(
            `${migrationsTableName}_created_at_unique`
          )} ON ${migrationTable} (created_at)`
        );
      } catch (error) {
        if (!isDuplicateKeyIndexError(error)) {
          throw error;
        }
      }
    };

    const latestMigrationQuery = sql`select hash, created_at from ${migrationTable} order by created_at desc limit 1`;

    const applyPendingMigrations = () =>
      session.transaction(async (tx) => {
        // Read the journal inside the transaction on every attempt, so a
        // retry skips migrations another migrator committed meanwhile.
        const dbMigrations = (await tx.execute(latestMigrationQuery)) as {
          hash: string;
          created_at: string;
        }[];
        const lastDbMigration = dbMigrations[0];

        for (const migration of migrations) {
          if (
            !lastDbMigration ||
            Number(lastDbMigration.created_at) < migration.folderMillis
          ) {
            for (const stmt of migration.sql) {
              await tx.execute(sql.raw(stmt));
            }

            await tx.execute(
              isDuckLake
                ? sql`insert into ${migrationTable} ("id", "hash", "created_at") select coalesce(max("id"), 0) + 1, ${migration.hash}, ${migration.folderMillis} from ${migrationTable}`
                : sql`insert into ${migrationTable} ("hash", "created_at") values(${migration.hash}, ${
                    migration.folderMillis
                  })`
            );
          }
        }
      });

    const isLatestMigrationApplied = async (): Promise<boolean> => {
      const latestMigration = migrations.at(-1);
      if (!latestMigration) {
        return false;
      }
      try {
        const [applied] = await session.all<{
          hash: string;
          created_at: string;
        }>(latestMigrationQuery);
        return (
          applied?.hash === latestMigration.hash &&
          Number(applied.created_at) === latestMigration.folderMillis
        );
      } catch {
        // The journal table may not exist yet when setup failed.
        return false;
      }
    };

    // DuckDB uses optimistic concurrency. A concurrent migrator on the same
    // database makes schema creation or migration DDL fail with a
    // write-write conflict, so retry the whole run with backoff.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await setupJournal();
        await applyPendingMigrations();
        return;
      } catch (error) {
        // Another migrator may have committed while this run failed.
        if (await isLatestMigrationApplied()) {
          return;
        }
        if (
          attempt >= MIGRATION_CONFLICT_MAX_ATTEMPTS ||
          !isTransactionConflictError(error)
        ) {
          throw error;
        }
        await delay(migrationRetryDelayMs(attempt));
      }
    }
  }

  // Drizzle passes prepareTyping unbound, so it must not use `this`.
  override prepareTyping(
    encoder: DriverValueEncoder<unknown, unknown>
  ): QueryTypingsValue {
    if (is(encoder, PgJsonb) || is(encoder, PgJson)) {
      throw new Error(PG_JSON_UNSUPPORTED_MESSAGE);
    } else if (is(encoder, PgArray)) {
      return arrayColumnTyping(encoder);
    } else if (is(encoder, PgNumeric)) {
      return 'decimal';
    } else if (is(encoder, PgTime)) {
      return 'time';
    } else if (is(encoder, PgTimestamp) || is(encoder, PgTimestampString)) {
      return 'timestamp';
    } else if (is(encoder, PgDate) || is(encoder, PgDateString)) {
      return 'date';
    } else if (is(encoder, PgUUID)) {
      return 'uuid';
    } else if (is(encoder, Column)) {
      return DUCKDB_SCALAR_COLUMN_TYPING;
    } else {
      return 'none';
    }
  }

  override buildRelationalQueryWithoutPK(
    config: Parameters<PgDialect['buildRelationalQueryWithoutPK']>[0]
  ): BuildRelationalQueryResult<PgTable, PgColumn> {
    const result = super.buildRelationalQueryWithoutPK(config);
    // Nested relations recurse through this method; rewrite once at the root.
    if (!config.nestedQueryRelation && is(result.sql, SQL)) {
      rewriteRelationalJsonChunks(
        result.sql.queryChunks,
        this.options.decimalMode === 'string'
      );
      keepNullArrayItems(result.selection);
      relationalSelections.set(result.sql, result.selection);
    }
    return result;
  }

  /** The parser stops at a NUL character, so inlined text spells it chr(0). */
  override escapeString(value: string): string {
    return formatLiteral(value);
  }

  override sqlToQuery(
    sqlObj: SQL,
    invokeSource?: 'indexes' | undefined
  ): QueryWithTypings {
    // First, let the parent generate the SQL string
    const result = super.sqlToQuery(withInlineText(sqlObj), invokeSource);

    // Apply AST-based transformations for DuckDB compatibility
    const transformed = transformSQL(result.sql, {
      qualifyJoinColumns: this.options.qualifyRawJoinColumns === true,
    });

    const query = {
      ...result,
      sql: castParams(
        transformed.sql,
        result.params.map((param, index) =>
          paramCastType(param, result.typings?.[index])
        )
      ),
    };
    const selection = relationalSelections.get(sqlObj);
    if (selection) relationalSelections.set(query, selection);
    return query;
  }
}
