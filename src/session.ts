import { AsyncLocalStorage } from 'node:async_hooks';
import { entityKind, is } from 'drizzle-orm/entity';
import type { Logger } from 'drizzle-orm/logger';
import { NoopLogger } from 'drizzle-orm/logger';
import { getTableConfig, PgArray, PgTransaction } from 'drizzle-orm/pg-core';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type {
  PgSelectBuilder,
  SelectedFields,
} from 'drizzle-orm/pg-core/query-builders';
import type { SelectedFieldsOrdered } from 'drizzle-orm/pg-core/query-builders/select.types';
import type {
  PgTransactionConfig,
  PreparedQueryConfig,
  PgQueryResultHKT,
} from 'drizzle-orm/pg-core/session';
import { PgPreparedQuery, PgSession } from 'drizzle-orm/pg-core/session';
import type {
  RelationalSchemaConfig,
  TablesRelationalConfig,
} from 'drizzle-orm/relations';
import {
  fillPlaceholders,
  Param,
  Placeholder,
  type Query,
  type QueryWithTypings,
  SQL,
  sql,
  type SQLWrapper,
} from 'drizzle-orm/sql/sql';
import type { WithSubquery } from 'drizzle-orm/subquery';
import { Column } from 'drizzle-orm/column';
import type { Assume } from 'drizzle-orm/utils';
import { skipQuotedOrComment } from './sql/array-bounds-text.ts';
import {
  compileRelationalRowNormalizer,
  compileResultMapper,
  resolveFieldDecoder,
  type RelationalSelectionItem,
} from './sql/result-mapper.ts';
import { arrayItemColumn, arraySuffix } from './array-types.ts';
import { appendValueOf } from './value-wrappers-core.ts';
import { TransactionRollbackError } from 'drizzle-orm/errors';
import type { DuckDBDialect } from './dialect.ts';
import { isArrayTyping, relationalSelectionOf } from './dialect.ts';
import type {
  DuckDBClientLike,
  DuckDBConnectionPool,
  DuckDBExecutionClient,
  RowData,
} from './client.ts';
import {
  APPEND_DEFAULT,
  appendRowsOnClient,
  executeArrowOnClient,
  executeArraysOnClient,
  executeInBatches,
  executeInBatchesRaw,
  executeOnClient,
  prepareParams,
  type DateParamType,
  type ExecuteBatchesRawChunk,
  type ExecuteInBatchesOptions,
} from './client.ts';
import { isNodeApiConnection, isPool } from './client.ts';
import type { PreparedStatementCacheConfig } from './options.ts';
import {
  createDuckDBSelectMethods,
  DuckDBQueryBuilder,
  type DuckDBSelectBuilder,
} from './select-builder.ts';

export type { DuckDBClientLike, RowData } from './client.ts';

// A statement can take multiple native calls (prepare/bind/run, or a probe
// followed by an append), and BEGIN must not land between them. Statements on
// a shared connection may overlap each other, as DuckDB queues their native
// calls. A transaction waits for every earlier statement, and later work waits
// for the transaction. Pooled sessions already get this from their leases.
type ConnectionTurn = {
  /** Settles when the transaction that opened this turn ends. */
  open?: Promise<void>;
  /** Statements that belong to this turn, waiting or running. */
  statements: number;
  drained?: () => void;
};
const connectionTurns = new WeakMap<object, ConnectionTurn>();

function currentTurn(client: object): ConnectionTurn {
  let turn = connectionTurns.get(client);
  if (!turn) {
    turn = { statements: 0 };
    connectionTurns.set(client, turn);
  }
  return turn;
}

async function acquireForStatement(client: object): Promise<() => void> {
  const turn = currentTurn(client);
  // Count before waiting, so a later transaction queues behind this one.
  turn.statements++;
  if (turn.open) await turn.open;
  return () => {
    if (--turn.statements === 0) turn.drained?.();
  };
}

async function acquireForTransaction(client: object): Promise<() => void> {
  const previous = currentTurn(client);
  let release!: () => void;
  const next: ConnectionTurn = {
    open: new Promise<void>((resolve) => {
      release = resolve;
    }),
    statements: 0,
  };
  connectionTurns.set(client, next);
  if (previous.open) await previous.open;
  if (previous.statements) {
    await new Promise<void>((resolve) => {
      previous.drained = resolve;
    });
  }
  return () => {
    next.open = undefined;
    release();
  };
}

// The session and its prepared queries share one lifetime, even if a caller
// keeps a reference after the physical connection returns to a pool.
class TransactionScopeEntry {
  active = true;
  readonly failures: unknown[] = [];
  readonly openStreams = new Set<() => Promise<void>>();
  private running = 0;
  private drained?: () => void;

  assertActive(): void {
    if (!this.active) {
      throw new Error(
        'The transaction ended. Run transaction queries inside the transaction callback.'
      );
    }
  }

  start(): void {
    this.assertActive();
    this.running++;
  }

  end(): void {
    if (--this.running === 0) this.drained?.();
  }

  async finish(): Promise<void> {
    this.active = false;
    // A native appender, for example, can still be waiting on its column
    // probe. It must finish on this lease, before either COMMIT or ROLLBACK.
    if (this.running) {
      await new Promise<void>((resolve) => {
        this.drained = resolve;
      });
    }
    for (const close of this.openStreams) await close();
    this.openStreams.clear();
  }
}

// Maps each client with a transaction open in this async context to that
// transaction.
const transactionScope = new AsyncLocalStorage<
  Map<object, TransactionScopeEntry>
>();

function activeScopeEntry(client: object): TransactionScopeEntry | undefined {
  const entry = transactionScope.getStore()?.get(client);
  return entry?.active ? entry : undefined;
}

async function runInTransactionScope<T>(
  sharedClient: object | undefined,
  entry: TransactionScopeEntry,
  run: () => Promise<T>
): Promise<T> {
  try {
    if (!sharedClient) return await run();
    const scope = new Map(transactionScope.getStore());
    scope.set(sharedClient, entry);
    // A Drizzle builder is a lazy thenable. Resolve it inside the async
    // context, otherwise a returned db query waits for its own transaction.
    return await transactionScope.run(scope, async () => run());
  } finally {
    await entry.finish();
  }
}

async function runStatement<T>(
  client: object,
  shared: boolean,
  owner: TransactionScopeEntry | undefined,
  run: () => Promise<T>,
  onError?: (error: unknown) => void
): Promise<T> {
  const scope = owner ?? (shared ? activeScopeEntry(client) : undefined);
  const release =
    !scope && shared ? await acquireForStatement(client) : undefined;
  scope?.start();
  try {
    return await run();
  } catch (error) {
    scope?.failures.push(error);
    onError?.(error);
    throw error;
  } finally {
    scope?.end();
    release?.();
  }
}

function isNoActiveTransactionError(error: unknown): boolean {
  return (
    error instanceof Error && /no transaction is active/i.test(error.message)
  );
}

type QueryMetadata = {
  type: 'select' | 'update' | 'delete' | 'insert';
  tables: string[];
};

type CacheConfig = {
  enable?: boolean;
  autoInvalidate?: boolean;
  tag?: string;
  config?: unknown;
};

function isSavepointSyntaxError(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message) {
    return false;
  }
  return (
    error.message.toLowerCase().includes('savepoint') &&
    error.message.toLowerCase().includes('syntax error')
  );
}

function isTransactionAbortedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.toLowerCase().includes('transaction is aborted')
  );
}

const VALID_TRANSACTION_ISOLATION_LEVELS = new Set<string>([
  'read uncommitted',
  'read committed',
  'repeatable read',
  'serializable',
]);

const VALID_TRANSACTION_ACCESS_MODES = new Set<string>([
  'read only',
  'read write',
]);

function assertValidTransactionOption(
  label: string,
  value: string | undefined,
  validValues: ReadonlySet<string>
): void {
  if (!value || validValues.has(value)) {
    return;
  }

  throw new Error(
    `Invalid transaction ${label} "${value}". Expected one of: ${Array.from(
      validValues
    ).join(', ')}.`
  );
}

const TRANSACTION_CONFIG_WARNING =
  'Transaction config is not supported by DuckDB and is ignored. Passing it will throw in the next major version.';

let hasWarnedTransactionConfig = false;

function warnTransactionConfigIgnored(): void {
  if (hasWarnedTransactionConfig) {
    return;
  }
  hasWarnedTransactionConfig = true;
  console.warn(TRANSACTION_CONFIG_WARNING);
}

/**
 * Params bound to a non-array column must keep their string value even when
 * it looks like a Postgres array literal, for example `{}` in a text column
 * or a braced UUID in a uuid column. The dialect types untyped params as
 * 'none', so every typing except an array column marks a scalar column.
 */
function getScalarParamIndexes(
  params: unknown[],
  typings: QueryWithTypings['typings']
): Set<number> | undefined {
  let indexes: Set<number> | undefined;
  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    const typing = typings?.[index];
    const isScalar =
      (typing !== undefined && typing !== 'none' && !isArrayTyping(typing)) ||
      (is(param, Param) &&
        is(param.value, Placeholder) &&
        is(param.encoder, Column) &&
        !is(param.encoder, PgArray));
    if (isScalar) {
      indexes ??= new Set();
      indexes.add(index);
    }
  }
  return indexes;
}

/**
 * Drizzle encodes an empty pg-core array as '{}', which has no item type to
 * bind a list with. DuckDB casts the string '[]' to an empty list of the
 * column type instead. `source` holds the built params, whose placeholders
 * are still Param objects with their column encoder.
 */
function bindEmptyArrays(
  source: unknown[],
  values: unknown[],
  typings?: QueryWithTypings['typings']
): unknown[] {
  let result = values;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] !== '{}') continue;
    const param = source[index];
    const isArrayParam =
      isArrayTyping(typings?.[index]) ||
      (is(param, Param) && is(param.encoder, PgArray));
    if (!isArrayParam) continue;
    if (result === values) result = values.slice();
    result[index] = '[]';
  }
  return result;
}

function isNumericColumn(decoder: unknown): boolean {
  return (
    is(decoder, Column) &&
    arrayItemColumn(decoder as Column).columnType.startsWith('PgNumeric')
  );
}

/**
 * DECIMAL columns are read as exact strings so numeric() columns keep every
 * digit, as node-postgres does for NUMERIC. Fields that decode to a string,
 * such as Drizzle's sum() and avg(), keep them too, without trailing zeros.
 * Any other field, such as sql`sum(${t.price})`, gets a JS number.
 */
function restoreNonNumericDecimals(
  rows: unknown[][],
  fields: readonly unknown[],
  decimalColumns: readonly number[]
): void {
  const steps: Array<[index: number, convert: (text: string) => unknown]> = [];
  for (const index of decimalColumns) {
    const decoder =
      fields[index] === undefined
        ? undefined
        : resolveFieldDecoder(fields[index]);
    if (isNumericColumn(decoder)) continue;
    steps.push([
      index,
      decoder?.mapFromDriverValue === String ? trimDecimal : Number,
    ]);
  }
  if (steps.length === 0) {
    return;
  }
  for (const row of rows) {
    for (const [index, convert] of steps) {
      row[index] = mapDecimalText(row[index], convert);
    }
  }
}

function mapDecimalText(
  value: unknown,
  convert: (text: string) => unknown
): unknown {
  if (typeof value === 'string') return convert(value);
  return Array.isArray(value)
    ? value.map((item) => mapDecimalText(item, convert))
    : value;
}

function trimDecimal(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

/** numeric().array() columns need exact text for the items of their lists. */
function exactDecimalsFor(fields: readonly unknown[]): true | 'lists' {
  return fields.some((field) => {
    const decoder = field !== undefined && resolveFieldDecoder(field);
    return isNumericColumn(decoder) && arraySuffix(decoder as Column) !== '';
  })
    ? 'lists'
    : true;
}

interface QueryParamPreparationOptions {
  logger: Logger;
  queryString: string;
  params: unknown[];
  rejectStringArrayLiterals: boolean;
  warnOnStringArrayLiteral?: (sql: string) => void;
  scalarParamIndexes?: ReadonlySet<number>;
}

function prepareQueryParams({
  logger,
  queryString,
  params,
  rejectStringArrayLiterals,
  warnOnStringArrayLiteral,
  scalarParamIndexes,
}: QueryParamPreparationOptions): unknown[] {
  const preparedParams = prepareParams(params, {
    rejectStringArrayLiterals,
    warnOnStringArrayLiteral: rejectStringArrayLiterals
      ? undefined
      : () => warnOnStringArrayLiteral?.(queryString),
    scalarParamIndexes,
  });

  logger.logQuery(queryString, preparedParams);
  return preparedParams;
}

/**
 * Column encoders such as `duckDbStruct` return SQL literals, because node-api
 * cannot bind those values. Drizzle inlines them when it builds a query, but
 * values filled in for `sql.placeholder()` arrive after that. Splice such
 * values into the statement text and renumber the remaining parameters.
 */
function inlineSqlParams(
  dialect: DuckDBDialect,
  queryString: string,
  params: unknown[],
  scalarParamIndexes: ReadonlySet<number> | undefined
): {
  queryString: string;
  params: unknown[];
  scalarParamIndexes: ReadonlySet<number> | undefined;
} {
  if (!params.some((param) => is(param, SQL))) {
    return { queryString, params, scalarParamIndexes };
  }

  const inlined = params.map((param) => {
    if (!is(param, SQL)) return undefined;
    const rendered = dialect.sqlToQuery(param);
    if (rendered.params.length > 0) {
      throw new Error(
        'A sql.placeholder() value was encoded to SQL with its own parameters, which cannot be inlined. Pass the value directly instead of through a placeholder.'
      );
    }
    return rendered.sql;
  });
  const remaining: unknown[] = [];
  const newIndexes = params.map((param, index) => {
    if (inlined[index] !== undefined) return -1;
    remaining.push(param);
    return remaining.length - 1;
  });

  let text = '';
  for (let i = 0; i < queryString.length; ) {
    const skipped = skipQuotedOrComment(queryString, i);
    if (skipped !== i) {
      text += queryString.slice(i, skipped);
      i = skipped;
      continue;
    }
    const match =
      queryString[i] === '$' ? /^\$(\d+)/.exec(queryString.slice(i)) : null;
    if (!match) {
      text += queryString[i];
      i += 1;
      continue;
    }
    const index = Number(match[1]) - 1;
    const literal = inlined[index];
    text +=
      literal !== undefined
        ? `(${literal})`
        : `$${(newIndexes[index] ?? index) + 1}`;
    i += match[0].length;
  }

  const remappedScalars = scalarParamIndexes
    ? new Set(
        [...scalarParamIndexes]
          .map((index) => newIndexes[index] ?? -1)
          .filter((index) => index >= 0)
      )
    : undefined;
  return {
    queryString: text,
    params: remaining,
    scalarParamIndexes: remappedScalars,
  };
}

export class DuckDBPreparedQuery<
  T extends PreparedQueryConfig,
> extends PgPreparedQuery<T> {
  static readonly [entityKind]: string = 'DuckDBPreparedQuery';
  private resultMapper?: (row: unknown[]) => T['execute'];
  private relationalRowNormalizer?: (row: unknown[]) => void;

  constructor(
    private client: DuckDBClientLike,
    private dialect: DuckDBDialect,
    private queryString: string,
    private params: unknown[],
    private logger: Logger,
    private fields: SelectedFieldsOrdered | undefined,
    private _isResponseInArrayMode: boolean,
    private customResultMapper:
      | ((rows: unknown[][]) => T['execute'])
      | undefined,
    private rejectStringArrayLiterals: boolean,
    private prepareCache: PreparedStatementCacheConfig | undefined,
    queryMetadata?: QueryMetadata,
    cacheConfig?: CacheConfig,
    private warnOnStringArrayLiteral?: (sql: string) => void,
    private scalarParamIndexes?: ReadonlySet<number>,
    private onStatementError?: (error: unknown) => void,
    private decimalMode: 'number' | 'string' = 'number',
    private waitForTransactions = false,
    private relationalSelection?: readonly RelationalSelectionItem[],
    private dateParams?: DateParamType,
    private scope?: TransactionScopeEntry
  ) {
    super(
      ...([
        { sql: queryString, params },
        undefined,
        queryMetadata,
        cacheConfig,
      ] as unknown as ConstructorParameters<typeof PgPreparedQuery>)
    );
  }

  async execute(
    placeholderValues: Record<string, unknown> | undefined = {}
  ): Promise<T['execute']> {
    return runStatement(
      this.client,
      this.waitForTransactions,
      this.scope,
      () => this.executeQuery(placeholderValues),
      this.onStatementError
    );
  }

  private async executeQuery(
    placeholderValues: Record<string, unknown>
  ): Promise<T['execute']> {
    const filled = inlineSqlParams(
      this.dialect,
      this.queryString,
      bindEmptyArrays(
        this.params,
        fillPlaceholders(this.params, placeholderValues)
      ),
      this.scalarParamIndexes
    );
    const queryString = filled.queryString;
    const params = prepareQueryParams({
      logger: this.logger,
      queryString,
      params: filled.params,
      rejectStringArrayLiterals: this.rejectStringArrayLiterals,
      warnOnStringArrayLiteral: this.warnOnStringArrayLiteral,
      scalarParamIndexes: filled.scalarParamIndexes,
    });

    const { fields, joinsNotNullableMap, customResultMapper } =
      this as typeof this & { joinsNotNullableMap?: Record<string, boolean> };

    // Match PgPreparedQuery: relational queries pass a result mapper without
    // fields and expect array rows, including for empty results.
    if (!fields && !customResultMapper) {
      const rows = await executeOnClient(this.client, queryString, params, {
        prepareCache: this.prepareCache,
        decimalMode: this.decimalMode,
        dateParams: this.dateParams,
      });

      return rows as T['execute'];
    }

    // Relational queries without a known selection cannot tell DECIMAL
    // columns from other DECIMAL fields, so they keep doubles.
    const relationalSelection = customResultMapper
      ? this.relationalSelection
      : undefined;
    const decimalFields = (relationalSelection ?? fields)?.map(
      ({ field }) => field
    );
    const { rows, exactDecimalColumns } = await executeArraysOnClient(
      this.client,
      queryString,
      params,
      {
        prepareCache: this.prepareCache,
        exactDecimals: decimalFields && exactDecimalsFor(decimalFields),
        decimalMode: this.decimalMode,
        dateParams: this.dateParams,
      }
    );

    if (exactDecimalColumns && decimalFields && this.decimalMode !== 'string') {
      restoreNonNumericDecimals(rows, decimalFields, exactDecimalColumns);
    }

    if (customResultMapper) {
      if (relationalSelection) {
        this.relationalRowNormalizer ??=
          compileRelationalRowNormalizer(relationalSelection);
        for (const row of rows) this.relationalRowNormalizer(row);
      }
      return customResultMapper(rows);
    }

    this.resultMapper ??= compileResultMapper<T['execute']>(
      fields!,
      joinsNotNullableMap
    );
    return rows.map(this.resultMapper);
  }

  all(
    placeholderValues: Record<string, unknown> | undefined = {}
  ): Promise<T['all']> {
    return this.execute(placeholderValues);
  }

  isResponseInArrayMode(): boolean {
    return this._isResponseInArrayMode;
  }
}

export interface DuckDBSessionOptions {
  decimalMode?: 'number' | 'string';
  dateParams?: DateParamType;
  logger?: Logger;
  rejectStringArrayLiterals?: boolean;
  arrayLiteralWarning?: (query: string) => void;
  prepareCache?: PreparedStatementCacheConfig;
}

export class DuckDBSession<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends PgSession<DuckDBQueryResultHKT, TFullSchema, TSchema> {
  static readonly [entityKind]: string = 'DuckDBSession';

  protected override dialect: DuckDBDialect;
  private logger: Logger;
  private rejectStringArrayLiterals: boolean;
  private prepareCache: PreparedStatementCacheConfig | undefined;
  private hasWarnedArrayLiteral = false;
  private rollbackOnly = false;
  private rollbackOnlyCause: unknown;
  private scope?: TransactionScopeEntry;

  constructor(
    private client: DuckDBClientLike,
    dialect: DuckDBDialect,
    private schema: RelationalSchemaConfig<TSchema> | undefined,
    private options: DuckDBSessionOptions = {}
  ) {
    super(dialect);
    this.dialect = dialect;
    this.logger = options.logger ?? new NoopLogger();
    this.rejectStringArrayLiterals = options.rejectStringArrayLiterals ?? false;
    this.prepareCache = options.prepareCache;
    this.options = {
      ...options,
      prepareCache: this.prepareCache,
    };
  }

  prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    name: string | undefined,
    isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => T['execute'],
    queryMetadata?: QueryMetadata,
    cacheConfig?: CacheConfig
  ): PgPreparedQuery<T> {
    void name; // DuckDB doesn't support prepared statement names but the signature must match.
    return new DuckDBPreparedQuery(
      this.client,
      this.dialect,
      query.sql,
      bindEmptyArrays(
        query.params,
        query.params,
        (query as QueryWithTypings).typings
      ),
      this.logger,
      fields,
      isResponseInArrayMode,
      customResultMapper,
      this.rejectStringArrayLiterals,
      this.prepareCache,
      queryMetadata,
      cacheConfig,
      this.rejectStringArrayLiterals
        ? undefined
        : this.warnOnStringArrayLiteral,
      getScalarParamIndexes(query.params, (query as QueryWithTypings).typings),
      undefined,
      this.options.decimalMode,
      this.waitsForTransactions(),
      relationalSelectionOf(query),
      this.options.dateParams,
      this.scope
    );
  }

  /** Root sessions on one shared connection queue behind its transaction. */
  private waitsForTransactions(): boolean {
    return !this.scope && !isPool(this.client);
  }

  private currentScope(): TransactionScopeEntry | undefined {
    return (
      this.scope ??
      (this.waitsForTransactions() ? activeScopeEntry(this.client) : undefined)
    );
  }

  /** @internal */
  assertTransactionActive(): void {
    this.scope?.assertActive();
  }

  override async transaction<T>(
    transaction: (tx: DuckDBTransaction<TFullSchema, TSchema>) => Promise<T>,
    config?: PgTransactionConfig
  ): Promise<T> {
    if (config) {
      warnTransactionConfigIgnored();
    }

    this.assertTransactionActive();
    if (isPool(this.client)) {
      return this.runTransaction(transaction, this.client);
    }

    if (this.currentScope()) {
      throw new Error(
        'A transaction is already open on this connection. Use tx.transaction() to nest a transaction.'
      );
    }
    const release = await acquireForTransaction(this.client);
    try {
      return await this.runTransaction(transaction);
    } finally {
      release();
    }
  }

  private async runTransaction<T>(
    transaction: (tx: DuckDBTransaction<TFullSchema, TSchema>) => Promise<T>,
    pool?: DuckDBConnectionPool
  ): Promise<T> {
    const pinnedConnection = pool ? await pool.acquire() : undefined;

    const session = new DuckDBSession<TFullSchema, TSchema>(
      pinnedConnection ?? this.client,
      this.dialect,
      this.schema,
      this.options
    );
    const scope = new TransactionScopeEntry();
    session.scope = scope;

    const tx = new DuckDBTransaction<TFullSchema, TSchema>(
      this.dialect,
      session,
      this.schema
    );

    // A connection whose ROLLBACK failed may still be inside the transaction
    // and must not serve other callers.
    let connectionClean = true;
    try {
      await tx.execute(sql`BEGIN TRANSACTION;`);

      let result: T;
      try {
        result = await runInTransactionScope(
          pool ? undefined : this.client,
          scope,
          () => transaction(tx)
        );
        if (session.isRollbackOnly()) {
          throw session.rollbackOnlyError();
        }
        await session.assertTransactionNotAborted();
      } catch (error) {
        connectionClean = await session.rollbackQuietly();
        throw error;
      }

      try {
        await session.executeControl('commit');
      } catch (error) {
        // A failed COMMIT usually ends the transaction already. Roll back in
        // case it did not, but surface the commit error.
        connectionClean = await session.rollbackQuietly();
        throw error;
      }
      return result;
    } finally {
      if (pinnedConnection && pool) {
        if (!connectionClean && pool.discard) {
          await pool.discard(pinnedConnection);
        } else {
          await pool.release(pinnedConnection);
        }
      }
    }
  }

  private warnOnStringArrayLiteral = (query: string) => {
    if (this.hasWarnedArrayLiteral) {
      return;
    }
    this.hasWarnedArrayLiteral = true;
    if (this.options.arrayLiteralWarning) {
      this.options.arrayLiteralWarning(query);
      return;
    }
    this.logger.logQuery(
      `[duckdb] ${arrayLiteralWarning}\nquery: ${query}`,
      []
    );
  };

  // Only the driver may issue these statements after the callback closes.
  private async executeControl(
    statement: 'commit' | 'rollback' | 'select 1'
  ): Promise<void> {
    this.logger.logQuery(statement, []);
    await executeOnClient(this.client, statement, []);
  }

  /**
   * DuckDB 1.x keeps parser, binder and catalog failures recoverable but
   * aborts the transaction on execution failures. DuckDB 2.0 aborts it on
   * every failure. COMMIT then succeeds without saving anything, so probe the
   * transaction before committing.
   */
  private async assertTransactionNotAborted(): Promise<void> {
    const failures = this.scope?.failures;
    if (!failures?.length) {
      return;
    }

    try {
      await this.executeControl('select 1');
    } catch {
      const cause =
        failures.find(
          (error) =>
            !isSavepointSyntaxError(error) && !isTransactionAbortedError(error)
        ) ?? failures[0];
      throw new Error(
        'DuckDB aborted the transaction because a statement inside it failed. No changes were committed. Rethrow the statement error, or catch it outside db.transaction(), instead of continuing the transaction.',
        { cause }
      );
    }
  }

  /**
   * Roll back and report whether the connection is out of the transaction.
   * DuckDB reports "no transaction is active" when a failed statement or
   * COMMIT already ended it. Any other failure keeps the original error.
   */
  private async rollbackQuietly(): Promise<boolean> {
    try {
      await this.executeControl('rollback');
      return true;
    } catch (error) {
      return isNoActiveTransactionError(error);
    }
  }

  /**
   * DuckDB has no SAVEPOINT statement. Probing for one is a parser error, and
   * from DuckDB 2.0 any failed statement aborts the open transaction, so
   * native connections skip the probe. pg_duckdb clients speak Postgres and
   * still probe.
   */
  lacksSavepoints(): boolean {
    return !isPool(this.client) && isNodeApiConnection(this.client);
  }

  private rollbackOnlyError(): TransactionRollbackError {
    const error = new TransactionRollbackError();
    if (this.rollbackOnlyCause !== undefined) {
      error.message =
        'A nested transaction failed. DuckDB has no savepoints, so the outer transaction was rolled back.';
      (error as Error & { cause?: unknown }).cause = this.rollbackOnlyCause;
    }
    return error;
  }

  private prepareQueryExecution(query: SQL): {
    sql: string;
    params: unknown[];
  } {
    const builtQuery = this.dialect.sqlToQuery(query);
    const params = prepareQueryParams({
      logger: this.logger,
      queryString: builtQuery.sql,
      params: bindEmptyArrays(
        builtQuery.params,
        builtQuery.params,
        builtQuery.typings
      ),
      rejectStringArrayLiterals: this.rejectStringArrayLiterals,
      warnOnStringArrayLiteral: this.warnOnStringArrayLiteral,
      scalarParamIndexes: getScalarParamIndexes(
        builtQuery.params,
        builtQuery.typings
      ),
    });
    return { sql: builtQuery.sql, params };
  }

  private trackStreamFailures<T>(
    stream: AsyncGenerator<T, void, void>
  ): AsyncGenerator<T, void, void> {
    const session = this;
    const owner = this.currentScope();
    return (async function* () {
      // A stream created on db before BEGIN can first acquire its connection
      // inside the callback. Track it in the transaction that actually reads it.
      const scope = owner ?? session.currentScope();
      scope?.assertActive();
      if (!scope && session.waitsForTransactions()) {
        // Wait for earlier statements, then let the native streaming marker
        // reject interleaved operations. Holding the turn across yield would
        // deadlock a query issued from the loop body.
        const release = await acquireForTransaction(session.client);
        release();
      }
      let endedWithTransaction = false;
      const close = async () => {
        endedWithTransaction = true;
        await stream.return(undefined);
      };
      scope?.openStreams.add(close);
      try {
        yield* stream;
        if (endedWithTransaction) {
          throw new Error(
            'The transaction ended before this stream was read to the end. Read transaction streams fully inside the transaction callback.'
          );
        }
      } catch (error) {
        if (!endedWithTransaction) scope?.failures.push(error);
        throw error;
      } finally {
        scope?.openStreams.delete(close);
      }
    })();
  }

  executeBatches<T extends RowData = RowData>(
    query: SQL,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<GenericRowData<T>[], void, void> {
    const { sql: queryString, params } = this.prepareQueryExecution(query);

    return this.trackStreamFailures(
      executeInBatches(this.client, queryString, params, {
        decimalMode: this.options.decimalMode,
        dateParams: this.options.dateParams,
        ...options,
      })
    ) as AsyncGenerator<GenericRowData<T>[], void, void>;
  }

  executeBatchesRaw(
    query: SQL,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<ExecuteBatchesRawChunk, void, void> {
    const { sql: queryString, params } = this.prepareQueryExecution(query);
    return this.trackStreamFailures(
      executeInBatchesRaw(this.client, queryString, params, {
        decimalMode: this.options.decimalMode,
        dateParams: this.options.dateParams,
        ...options,
      })
    );
  }

  async executeArrow(query: SQL): Promise<unknown> {
    const { sql: queryString, params } = this.prepareQueryExecution(query);
    return runStatement(
      this.client,
      this.waitsForTransactions(),
      this.scope,
      () =>
        executeArrowOnClient(this.client, queryString, params, {
          decimalMode: this.options.decimalMode,
          dateParams: this.options.dateParams,
        })
    );
  }

  /**
   * Append rows with DuckDB's appender, which is much faster than a
   * multi-row INSERT. Returns the number of rows appended. Either every row is
   * appended or none is.
   */
  async appendRows(
    table: PgTable,
    rows: readonly Record<string, unknown>[]
  ): Promise<number> {
    if (rows.length === 0) {
      return 0;
    }
    const { name, schema, columns } = getTableConfig(table);
    // Row objects use the table's property keys, as db.insert() does.
    const keyOf = new Map<PgColumn, string>();
    for (const [key, column] of Object.entries(
      table as unknown as Record<string, PgColumn>
    )) {
      keyOf.set(column, key);
    }
    const byName = new Map(columns.map((column) => [column.name, column]));

    // The appender commits each full buffer by itself, so a later failure
    // would leave the first rows in the table.
    if (rows.length > APPENDER_BUFFER_ROWS && !(await this.inTransaction())) {
      return this.transaction((tx) => tx.appendRows(table, rows as never));
    }

    return runStatement(
      this.client,
      this.waitsForTransactions(),
      this.scope,
      () =>
        appendRowsOnClient(
          this.client,
          { table: name, schema },
          rows.length,
          (columnNames) => {
            const known = new Set(columnNames);
            for (const column of columns) {
              if (!known.has(column.name)) {
                throw new Error(
                  `appendRows(): column "${column.name}" is not a column of table "${name}".`
                );
              }
            }
            const plan = columnNames.map((columnName) => {
              const column = byName.get(columnName);
              return column
                ? { column, key: keyOf.get(column) ?? column.name }
                : undefined;
            });
            return (rowIndex, columnIndex) => {
              const entry = plan[columnIndex];
              // Columns the Drizzle table does not declare take their default.
              if (!entry) return APPEND_DEFAULT;
              const { column, key } = entry;
              const row = rows[rowIndex]!;
              let value = Object.hasOwn(row, key) ? row[key] : undefined;
              if (value === undefined) {
                if (column.defaultFn !== undefined) {
                  value = column.defaultFn();
                } else if (
                  column.default === undefined &&
                  column.onUpdateFn !== undefined
                ) {
                  value = column.onUpdateFn();
                } else {
                  return APPEND_DEFAULT;
                }
              }
              if (value === null) return null;
              if (is(value, SQL)) {
                throw new Error(
                  `appendRows(): column "${column.name}" got a SQL expression, which the appender cannot evaluate. Use db.insert() for such rows.`
                );
              }
              // The appender takes a list, not Drizzle's '{...}' array text.
              const driverValue = is(column, PgArray)
                ? column.mapToDriverValue(value as unknown[], true)
                : column.mapToDriverValue(value);
              if (is(driverValue, SQL)) {
                const appendValue = appendValueOf(driverValue);
                if (appendValue !== undefined) return appendValue;
                throw new Error(
                  `appendRows(): column "${column.name}" encodes this value as a SQL literal (a struct, union, empty list, or a list of objects or blobs), which the appender cannot take. Use db.insert() for such rows.`
                );
              }
              return driverValue;
            };
          }
        )
    );
  }

  /**
   * Whether statements on this session run in a transaction, including one
   * the caller opened with a raw BEGIN. DuckDB numbers transactions, so two
   * statements share a number only inside one. A second BEGIN would fail, and
   * from DuckDB 2.0 a failed statement aborts the open transaction.
   */
  private async inTransaction(): Promise<boolean> {
    if (this.currentScope()) return true;
    if (isPool(this.client) || !isNodeApiConnection(this.client)) return false;
    const current = () =>
      executeOnClient(this.client, 'select txid_current() as id', []);
    const [[first], [second]] = [await current(), await current()];
    return first?.id === second?.id;
  }

  markRollbackOnly(cause?: unknown): void {
    this.rollbackOnly = true;
    this.rollbackOnlyCause ??= cause;
  }

  isRollbackOnly(): boolean {
    return this.rollbackOnly;
  }
}

type PgTransactionInternals<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> = {
  dialect: DuckDBDialect;
  session: DuckDBSession<TFullSchema, TSchema>;
};

type DuckDBTransactionWithInternals<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> = PgTransactionInternals<TFullSchema, TSchema> &
  DuckDBTransaction<TFullSchema, TSchema>;

export class DuckDBTransaction<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends PgTransaction<DuckDBQueryResultHKT, TFullSchema, TSchema> {
  static readonly [entityKind]: string = 'DuckDBTransaction';

  constructor(
    dialect: DuckDBDialect,
    session: DuckDBSession<TFullSchema, TSchema>,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    nestedIndex = 0
  ) {
    super(dialect, session, schema, nestedIndex);
    this.$with = new DuckDBQueryBuilder(dialect).$with;
  }

  private getInternals(): DuckDBTransactionWithInternals<TFullSchema, TSchema> {
    // PgTransaction keeps dialect/session private, but DuckDB transaction
    // helpers need the session for DuckDB-specific execution paths.
    return this as unknown as DuckDBTransactionWithInternals<
      TFullSchema,
      TSchema
    >;
  }

  private markRollbackOnly(cause?: unknown): void {
    this.getInternals().session.markRollbackOnly(cause);
  }

  private selectMethods(withList?: WithSubquery[]) {
    const { dialect, session } = this.getInternals();
    return createDuckDBSelectMethods(
      session as unknown as PgSession<DuckDBQueryResultHKT>,
      dialect,
      withList
    );
  }

  override with(
    ...queries: WithSubquery[]
  ): ReturnType<
    PgTransaction<DuckDBQueryResultHKT, TFullSchema, TSchema>['with']
  > {
    return {
      ...super.with(...queries),
      ...this.selectMethods(queries),
    } as ReturnType<
      PgTransaction<DuckDBQueryResultHKT, TFullSchema, TSchema>['with']
    >;
  }

  override select(): DuckDBSelectBuilder<undefined>;
  override select<TSelection extends SelectedFields>(
    fields: TSelection
  ): DuckDBSelectBuilder<TSelection>;
  override select(
    fields?: SelectedFields
  ): DuckDBSelectBuilder<SelectedFields | undefined> {
    return this.selectMethods().select(fields);
  }

  override selectDistinct(): PgSelectBuilder<undefined>;
  override selectDistinct<TSelection extends SelectedFields>(
    fields: TSelection
  ): PgSelectBuilder<TSelection>;
  override selectDistinct(
    fields?: SelectedFields
  ): PgSelectBuilder<SelectedFields | undefined> {
    return this.selectMethods().selectDistinct(fields);
  }

  override selectDistinctOn(
    on: (PgColumn | SQLWrapper)[]
  ): PgSelectBuilder<undefined>;
  override selectDistinctOn<TSelection extends SelectedFields>(
    on: (PgColumn | SQLWrapper)[],
    fields: TSelection
  ): PgSelectBuilder<TSelection>;
  override selectDistinctOn(
    on: (PgColumn | SQLWrapper)[],
    fields?: SelectedFields
  ): PgSelectBuilder<SelectedFields | undefined> {
    return this.selectMethods().selectDistinctOn(on, fields);
  }

  rollback(): never {
    throw new TransactionRollbackError();
  }

  /**
   * @deprecated DuckDB has no SET TRANSACTION statement, so transaction config
   * is ignored. This helper will be removed in the next major version.
   */
  getTransactionConfigSQL(config: PgTransactionConfig): SQL {
    assertValidTransactionOption(
      'isolation level',
      config.isolationLevel,
      VALID_TRANSACTION_ISOLATION_LEVELS
    );
    assertValidTransactionOption(
      'access mode',
      config.accessMode,
      VALID_TRANSACTION_ACCESS_MODES
    );

    if (
      config.deferrable !== undefined &&
      typeof config.deferrable !== 'boolean'
    ) {
      throw new Error(
        `Invalid transaction deferrable flag "${String(
          config.deferrable
        )}". Expected a boolean.`
      );
    }

    const chunks: string[] = [];
    if (config.isolationLevel) {
      chunks.push(`isolation level ${config.isolationLevel}`);
    }
    if (config.accessMode) {
      chunks.push(config.accessMode);
    }
    if (typeof config.deferrable === 'boolean') {
      chunks.push(config.deferrable ? 'deferrable' : 'not deferrable');
    }
    return sql.raw(chunks.join(' '));
  }

  /**
   * @deprecated DuckDB has no SET TRANSACTION statement. This method is a
   * no-op that warns once, and passing config will throw in the next major
   * version.
   */
  setTransaction(config: PgTransactionConfig): Promise<void> {
    void config;
    warnTransactionConfigIgnored();
    return Promise.resolve();
  }

  executeBatches<T extends RowData = RowData>(
    query: SQL,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<GenericRowData<T>[], void, void> {
    return this.getInternals().session.executeBatches<T>(query, options);
  }

  executeBatchesRaw(
    query: SQL,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<ExecuteBatchesRawChunk, void, void> {
    return this.getInternals().session.executeBatchesRaw(query, options);
  }

  executeArrow(query: SQL): Promise<unknown> {
    return this.getInternals().session.executeArrow(query);
  }

  /** Append rows inside this transaction. See `db.appendRows()`. */
  appendRows<TTable extends PgTable>(
    table: TTable,
    rows: readonly TTable['$inferInsert'][]
  ): Promise<number> {
    return this.getInternals().session.appendRows(table, rows);
  }

  override async transaction<T>(
    transaction: (tx: DuckDBTransaction<TFullSchema, TSchema>) => Promise<T>
  ): Promise<T> {
    const internals = this.getInternals();
    internals.session.assertTransactionActive();
    const savepoint = `drizzle_savepoint_${this.nestedIndex + 1}`;
    const savepointSql = sql.raw(`savepoint ${savepoint}`);
    const releaseSql = sql.raw(`release savepoint ${savepoint}`);
    const rollbackSql = sql.raw(`rollback to savepoint ${savepoint}`);

    const nestedTx = new DuckDBTransaction<TFullSchema, TSchema>(
      internals.dialect,
      internals.session,
      this.schema,
      this.nestedIndex + 1
    );

    // Check dialect-level savepoint support (per-instance, not global)
    if (
      internals.session.lacksSavepoints() ||
      internals.dialect.areSavepointsUnsupported()
    ) {
      return this.runNestedWithoutSavepoint(transaction, nestedTx);
    }

    let createdSavepoint = false;
    try {
      await internals.session.execute(savepointSql);
      internals.dialect.markSavepointsSupported();
      createdSavepoint = true;
    } catch (error) {
      if (!isSavepointSyntaxError(error)) {
        throw error;
      }
      internals.dialect.markSavepointsUnsupported();
      return this.runNestedWithoutSavepoint(transaction, nestedTx);
    }

    try {
      const result = await transaction(nestedTx);
      if (createdSavepoint) {
        await internals.session.execute(releaseSql);
      }
      return result;
    } catch (error) {
      // A successful rollback to the savepoint leaves the outer transaction
      // usable, matching Postgres. Only a failed rollback poisons it.
      try {
        await internals.session.execute(rollbackSql);
      } catch {
        this.markRollbackOnly();
      }
      throw error;
    }
  }

  private async runNestedWithoutSavepoint<T>(
    transaction: (tx: DuckDBTransaction<TFullSchema, TSchema>) => Promise<T>,
    nestedTx: DuckDBTransaction<TFullSchema, TSchema>
  ): Promise<T> {
    try {
      return await transaction(nestedTx);
    } catch (error) {
      this.markRollbackOnly(error);
      throw error;
    }
  }
}

/** Rows DuckDB's appender buffers before it writes them to the table. */
const APPENDER_BUFFER_ROWS = 204_800;

export type GenericRowData<T extends RowData = RowData> = T;

export type GenericTableData<T = RowData> = T[];

const arrayLiteralWarning =
  'Received a stringified Postgres-style array literal. Use duckDbList()/duckDbArray() or pass native arrays instead. You can also set rejectStringArrayLiterals=true to throw.';

export interface DuckDBQueryResultHKT extends PgQueryResultHKT {
  type: GenericTableData<Assume<this['row'], RowData>>;
}
