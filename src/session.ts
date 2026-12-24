import { AsyncLocalStorage } from 'node:async_hooks';
import { entityKind, is } from 'drizzle-orm/entity';
import type { Logger } from 'drizzle-orm/logger';
import { NoopLogger } from 'drizzle-orm/logger';
import { getTableName, getTableSchema } from 'drizzle-orm/table';
import { getTableColumns } from 'drizzle-orm/utils';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import {
  PgAsyncPreparedQuery,
  PgAsyncSession,
  PgAsyncTransaction,
} from 'drizzle-orm/pg-core/async/session';
import type { PgAsyncSelectBuilder } from 'drizzle-orm/pg-core/async/select';
import type { InferInsertModel } from 'drizzle-orm/table';
import type { SelectedFields } from 'drizzle-orm/pg-core/query-builders/select.types';
import type {
  PgQueryResultHKT,
  PgRawRow,
  PgTransactionConfig,
  PreparedQueryConfig,
} from 'drizzle-orm/pg-core/session';
import type { AnyRelations, EmptyRelations } from 'drizzle-orm/relations';
import {
  fillPlaceholders,
  isSQLWrapper,
  type Query,
  SQL,
  sql,
  type SQLWrapper,
} from 'drizzle-orm/sql/sql';
import type { WithSubquery } from 'drizzle-orm/subquery';
import { Column } from 'drizzle-orm/column';
import type { Assume } from 'drizzle-orm/utils';
import { skipQuotedOrComment } from './sql/array-bounds-text.ts';
import { resolveFieldDecoder } from './sql/result-mapper.ts';
import { arraySuffix } from './array-types.ts';
import { appendValueOf } from './value-wrappers-core.ts';
import { TransactionRollbackError } from 'drizzle-orm/errors';
import type { ParamKinds } from './codecs.ts';
import type { DuckDBDialect } from './dialect.ts';
import { mapperFieldsOf, paramKindsOf } from './dialect.ts';
import type {
  DuckDBClientLike,
  DuckDBConnectionPool,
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
  type ExecuteArraysResult,
  type ExecuteBatchesRawChunk,
  type ExecuteInBatchesOptions,
  type StreamBatchesOptions,
} from './client.ts';
import { isNodeApiConnection, isPool } from './client.ts';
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

const TRANSACTION_CONFIG_ERROR =
  'Transaction config is not supported by DuckDB, which has no SET TRANSACTION statement. Remove the config argument (isolationLevel, accessMode, deferrable).';

/** Reject any transaction config with at least one defined option. */
function assertNoTransactionConfig(config: unknown): void {
  // An object with no option set asks for nothing, so it is accepted.
  if (
    config &&
    (typeof config !== 'object' ||
      Object.values(config).some((value) => value !== undefined))
  ) {
    throw new Error(TRANSACTION_CONFIG_ERROR);
  }
}

/**
 * An empty array has no item type to bind a list with. DuckDB casts the
 * string '[]' to an empty list of the column type instead, so params bound to
 * a pg-core array column bind their empty array that way.
 */
function bindEmptyArrays(
  values: unknown[],
  kinds: ParamKinds | undefined
): unknown[] {
  if (!kinds?.arrays) return values;
  let result = values;
  for (const index of kinds.arrays) {
    const value = values[index];
    if (value !== '{}' && !(Array.isArray(value) && value.length === 0)) {
      continue;
    }
    if (result === values) result = values.slice();
    result[index] = '[]';
  }
  return result;
}

function isNumericColumn(decoder: unknown): boolean {
  return (
    is(decoder, Column) &&
    (decoder as Column).columnType.startsWith('PgNumeric')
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

/** A `$n` parameter reference at the regex's lastIndex. */
const PARAM_REFERENCE = /\$(\d+)/y;

/** Rewrite positional parameters only in SQL, leaving quoted text and comments intact. */
function rewriteParamReferences(
  query: string,
  replace: (index: number) => string
): string {
  let text = '';
  let copied = 0;
  for (let i = 0; i < query.length;) {
    const skipped = skipQuotedOrComment(query, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    if (query[i] === '$') {
      PARAM_REFERENCE.lastIndex = i;
      const match = PARAM_REFERENCE.exec(query);
      if (match) {
        text += query.slice(copied, i) + replace(Number(match[1]) - 1);
        i += match[0].length;
        copied = i;
        continue;
      }
    }
    i++;
  }
  return text + query.slice(copied);
}

/**
 * A prepared placeholder's encoder can return SQL after Drizzle has already
 * numbered the statement's parameters. Splice the expression in once, keeping
 * its data bound separately and shifting the following indexes accordingly.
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
  if (!params.some((param) => typeof param === 'object' && is(param, SQL))) {
    return { queryString, params, scalarParamIndexes };
  }

  const remaining: unknown[] = [];
  const scalars = new Set<number>();
  const replacements = params.map((param, index) => {
    const offset = remaining.length;
    if (!is(param, SQL)) {
      if (scalarParamIndexes?.has(index)) scalars.add(offset);
      remaining.push(param);
      return `$${offset + 1}`;
    }
    const rendered = dialect.sqlToQuery(param);
    const kinds = paramKindsOf(rendered);
    const values = bindEmptyArrays(rendered.params, kinds);
    for (let i = 0; i < values.length; i++) {
      if (kinds?.scalars?.has(i)) scalars.add(offset + i);
      remaining.push(values[i]);
    }
    const expression =
      offset && values.length
        ? rewriteParamReferences(rendered.sql, (i) => `$${offset + i + 1}`)
        : rendered.sql;
    return `(${expression})`;
  });

  return {
    queryString: rewriteParamReferences(
      queryString,
      (i) => replacements[i] ?? `$${i + 1}`
    ),
    params: remaining,
    scalarParamIndexes: scalars,
  };
}

type QueryMode = 'arrays' | 'objects' | 'raw';

type RowsMapper = (rows: unknown[]) => unknown;

/** A query builder that resolves to rows, such as `db.select().from(t)`. */
export type TypedRowsQuery<TRow> = SQLWrapper & PromiseLike<TRow[]>;

interface DuckDBPreparedQueryOptions {
  rejectStringArrayLiterals: boolean;
  warnOnStringArrayLiteral?: (sql: string) => void;
  paramKinds?: ParamKinds;
  onStatementError?: (error: unknown) => void;
  scope?: TransactionScopeEntry;
  decimalMode?: 'number' | 'string';
  waitForTransactions: boolean;
  dateParams?: DateParamType;
}

export class DuckDBPreparedQuery<
  T extends PreparedQueryConfig,
> extends PgAsyncPreparedQuery<T> {
  static override readonly [entityKind]: string = 'DuckDBPreparedQuery';

  constructor(
    private client: DuckDBClientLike,
    private dialect: DuckDBDialect,
    query: Query,
    private queryMode: QueryMode,
    private rowsMapper: RowsMapper | undefined,
    logger: Logger,
    private duckOptions: DuckDBPreparedQueryOptions,
    _queryMetadata?: unknown,
    _cacheConfig?: unknown
  ) {
    // Drizzle rc.6 removed the three cache arguments after logger. This
    // driver never installs a Drizzle cache. undefined in slot six also
    // leaves rc.6's paramsInErrors disabled, and JS ignores trailing args.
    const args = [
      (params?: unknown[]) => this.run(query.sql, params ?? []),
      query,
      rowsMapper,
      queryMode,
      logger,
      undefined,
      undefined,
      undefined,
      false,
    ];
    super(...(args as ConstructorParameters<typeof PgAsyncPreparedQuery>));
  }

  /**
   * Runs the statement directly, as 2.x did: errors keep DuckDB's own error
   * instead of drizzle-orm's DrizzleQueryError wrapper, and the logger sees
   * the params as they are bound.
   */
  override async execute(
    placeholderValues: Record<string, unknown> | undefined = {}
  ): Promise<T['execute']> {
    return runStatement(
      this.client,
      this.duckOptions.waitForTransactions,
      this.duckOptions.scope,
      () => this.executeQuery(placeholderValues),
      this.duckOptions.onStatementError
    ) as Promise<T['execute']>;
  }

  /** @internal The query and its row mapper, when its rows are decoded. */
  decodedRows(): { query: Query; mapRows: RowsMapper } | undefined {
    const mapRows = this.rowsMapper;
    return mapRows && this.queryMode === 'arrays' && mapperFieldsOf(mapRows)
      ? { query: this.query, mapRows }
      : undefined;
  }

  private async executeQuery(
    placeholderValues: Record<string, unknown>
  ): Promise<unknown> {
    const options = this.duckOptions;
    if (this.query.params.length === 0) {
      const params: unknown[] = [];
      this.logger.logQuery(this.query.sql, params);
      const rows = await this.run(this.query.sql, params);
      return this.rowsMapper ? this.rowsMapper(rows) : rows;
    }
    const filled = inlineSqlParams(
      this.dialect,
      this.query.sql,
      bindEmptyArrays(
        fillPlaceholders(this.query.params, placeholderValues),
        options.paramKinds
      ),
      options.paramKinds?.scalars
    );
    const params = prepareQueryParams({
      logger: this.logger,
      queryString: filled.queryString,
      params: filled.params,
      rejectStringArrayLiterals: options.rejectStringArrayLiterals,
      warnOnStringArrayLiteral: options.warnOnStringArrayLiteral,
      scalarParamIndexes: filled.scalarParamIndexes,
    });
    const rows = await this.run(filled.queryString, params);
    return this.rowsMapper ? this.rowsMapper(rows) : rows;
  }

  private async run(
    queryString: string,
    params: unknown[]
  ): Promise<unknown[]> {
    const { decimalMode, dateParams } = this.duckOptions;
    if (this.queryMode !== 'arrays') {
      return executeOnClient(this.client, queryString, params, {
        decimalMode,
        dateParams,
      });
    }

    // Rows of selects and relational queries keep exact DECIMAL text for
    // numeric() columns. Raw array queries, such as $count(), keep doubles.
    const fields = this.rowsMapper
      ? mapperFieldsOf(this.rowsMapper)
      : undefined;
    const { rows, exactDecimalColumns } = await executeArraysOnClient(
      this.client,
      queryString,
      params,
      {
        exactDecimals: fields && exactDecimalsFor(fields),
        decimalMode,
        dateParams,
      }
    );
    if (exactDecimalColumns && fields && decimalMode !== 'string') {
      restoreNonNumericDecimals(rows, fields, exactDecimalColumns);
    }
    return rows;
  }
}

export interface DuckDBSessionOptions {
  decimalMode?: 'number' | 'string';
  dateParams?: DateParamType;
  logger?: Logger;
  rejectStringArrayLiterals?: boolean;
  arrayLiteralWarning?: (query: string) => void;
}

export class DuckDBSession<
  TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncSession<DuckDBQueryResultHKT, TRelations> {
  static override readonly [entityKind]: string = 'DuckDBSession';

  protected override dialect: DuckDBDialect;
  private logger: Logger;
  private rejectStringArrayLiterals: boolean;
  private hasWarnedArrayLiteral = false;
  private rollbackOnly = false;
  private rollbackOnlyCause: unknown;
  private scope?: TransactionScopeEntry;

  constructor(
    private client: DuckDBClientLike,
    dialect: DuckDBDialect,
    private relations: TRelations,
    private options: DuckDBSessionOptions = {}
  ) {
    super(dialect);
    this.dialect = dialect;
    this.logger = options.logger ?? new NoopLogger();
    this.rejectStringArrayLiterals = options.rejectStringArrayLiterals ?? false;
  }

  prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    mode: QueryMode,
    name: string | boolean,
    mapper?: (rows: any[]) => any,
    _queryMetadata?: unknown,
    _cacheConfig?: unknown
  ): DuckDBPreparedQuery<T> {
    void name; // DuckDB doesn't support prepared statement names but the signature must match.
    return new DuckDBPreparedQuery<T>(
      this.client,
      this.dialect,
      query,
      mode,
      mapper,
      this.logger,
      {
        rejectStringArrayLiterals: this.rejectStringArrayLiterals,
        warnOnStringArrayLiteral: this.rejectStringArrayLiterals
          ? undefined
          : this.warnOnStringArrayLiteral,
        paramKinds: paramKindsOf(query),
        scope: this.scope,
        decimalMode: this.options.decimalMode,
        waitForTransactions: this.waitsForTransactions(),
        dateParams: this.options.dateParams,
      }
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
    transaction: (tx: DuckDBTransaction<TRelations>) => Promise<T>,
    config?: PgTransactionConfig
  ): Promise<T> {
    // Reject before a connection is leased or BEGIN runs.
    assertNoTransactionConfig(config);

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
    transaction: (tx: DuckDBTransaction<TRelations>) => Promise<T>,
    pool?: DuckDBConnectionPool
  ): Promise<T> {
    const pinnedConnection = pool ? await pool.acquire() : undefined;

    const session = new DuckDBSession<TRelations>(
      pinnedConnection ?? this.client,
      this.dialect,
      this.relations,
      this.options
    );
    const scope = new TransactionScopeEntry();
    session.scope = scope;

    const tx = new DuckDBTransaction<TRelations>(
      this.dialect,
      session,
      this.relations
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

  /**
   * The query and row mapper of a query builder, or undefined for raw SQL
   * and builders without decoded rows.
   */
  private decodedQuery(
    query: SQLWrapper | string
  ): { query: Query; mapRows: RowsMapper } | undefined {
    const builder = query as { _prepare?: () => unknown };
    if (typeof query === 'string' || typeof builder._prepare !== 'function') {
      return undefined;
    }
    const prepared = builder._prepare();
    return prepared instanceof DuckDBPreparedQuery
      ? prepared.decodedRows()
      : undefined;
  }

  private streamDecoded(
    { query, mapRows }: { query: Query; mapRows: RowsMapper },
    options: ExecuteInBatchesOptions
  ): AsyncGenerator<unknown[], void, void> {
    const decimalMode = options.decimalMode ?? this.options.decimalMode;
    // numeric() columns decode from exact text, as in an awaited select.
    const fields = mapperFieldsOf(mapRows) ?? [];
    const streamOptions: StreamBatchesOptions = {
      ...options,
      exactDecimals: exactDecimalsFor(fields),
    };
    const batches = this.executeBatchesRaw(query, streamOptions);
    return (async function* () {
      for await (const batch of batches) {
        const { rows, exactDecimalColumns } = batch as ExecuteArraysResult;
        if (exactDecimalColumns && decimalMode !== 'string') {
          restoreNonNumericDecimals(rows, fields, exactDecimalColumns);
        }
        const mapped = mapRows(rows);
        yield Array.isArray(mapped) ? mapped : [mapped];
      }
    })();
  }

  private prepareQueryExecution(query: SQLWrapper | Query | string): {
    sql: string;
    params: unknown[];
  } {
    if (typeof query === 'string') query = sql.raw(query);
    const builtQuery = isSQLWrapper(query)
      ? this.dialect.sqlToQuery(query.getSQL())
      : query;
    const kinds = paramKindsOf(builtQuery);
    const params = prepareQueryParams({
      logger: this.logger,
      queryString: builtQuery.sql,
      params: bindEmptyArrays(fillPlaceholders(builtQuery.params, {}), kinds),
      rejectStringArrayLiterals: this.rejectStringArrayLiterals,
      warnOnStringArrayLiteral: this.warnOnStringArrayLiteral,
      scalarParamIndexes: kinds?.scalars,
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

  executeBatches<TRow>(
    query: TypedRowsQuery<TRow>,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<TRow[], void, void>;
  executeBatches<T extends RowData = RowData>(
    query: SQLWrapper | string,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<GenericRowData<T>[], void, void>;
  executeBatches(
    query: SQLWrapper | string,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<unknown[], void, void> {
    const decoded = this.decodedQuery(query);
    if (decoded) return this.streamDecoded(decoded, options);
    const { sql: queryString, params } = this.prepareQueryExecution(query);

    return this.trackStreamFailures(
      executeInBatches(this.client, queryString, params, {
        decimalMode: this.options.decimalMode,
        dateParams: this.options.dateParams,
        ...options,
      })
    );
  }

  executeBatchesRaw(
    query: SQLWrapper | Query | string,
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

  async executeArrow(query: SQLWrapper | string): Promise<unknown> {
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
    if (!Array.isArray(rows)) {
      throw new TypeError(
        'appendRows() takes an array of rows. Wrap a single row in [].'
      );
    }
    if (rows.length === 0) {
      return 0;
    }
    const name = getTableName(table);
    const schema = getTableSchema(table);
    // Read column keys without constructing unrelated indexes and constraints.
    const byName = new Map<string, { column: PgColumn; key: string }>();
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      byName.set(column.name, { column, key });
    }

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
            for (const columnName of byName.keys()) {
              if (!known.has(columnName)) {
                throw new Error(
                  `appendRows(): column "${columnName}" is not a column of table "${name}".`
                );
              }
            }
            const plan = columnNames.map((columnName) => {
              const entry = byName.get(columnName);
              return (
                entry && {
                  ...entry,
                  encode: this.dialect.paramEncoderOf(entry.column),
                }
              );
            });
            return (rowIndex, columnIndex) => {
              const entry = plan[columnIndex];
              // Columns the Drizzle table does not declare take their default.
              if (!entry) return APPEND_DEFAULT;
              const { column, key, encode } = entry;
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
              if (typeof value === 'object' && is(value, SQL)) {
                throw new Error(
                  `appendRows(): column "${column.name}" got a SQL expression, which the appender cannot evaluate. Use db.insert() for such rows.`
                );
              }
              const driverValue = column.mapToDriverValue(value);
              if (typeof driverValue === 'object' && is(driverValue, SQL)) {
                const appendValue = appendValueOf(driverValue);
                if (appendValue !== undefined) return appendValue;
                throw new Error(
                  `appendRows(): column "${column.name}" encodes this value as a SQL literal (a struct, union, variant, or a list of objects or blobs), which the appender cannot take. Use db.insert() for such rows.`
                );
              }
              return encode ? encode(driverValue) : driverValue;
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

type PgTransactionInternals<TRelations extends AnyRelations> = {
  dialect: DuckDBDialect;
  session: DuckDBSession<TRelations>;
};

export class DuckDBTransaction<
  TRelations extends AnyRelations = EmptyRelations,
> extends PgAsyncTransaction<DuckDBQueryResultHKT, TRelations> {
  static override readonly [entityKind]: string = 'DuckDBTransaction';

  constructor(
    dialect: DuckDBDialect,
    session: DuckDBSession<TRelations>,
    relations: TRelations,
    nestedIndex = 0
  ) {
    // Relations arrive as native DuckDB values, so they are not JSON text.
    super(dialect, session, relations, nestedIndex, false);
    this.$with = new DuckDBQueryBuilder(dialect).$with;
  }

  private getInternals(): PgTransactionInternals<TRelations> {
    // drizzle-orm keeps dialect and session internal, but DuckDB transaction
    // helpers need the session for DuckDB-specific execution paths.
    return this as unknown as PgTransactionInternals<TRelations>;
  }

  private markRollbackOnly(cause?: unknown): void {
    this.getInternals().session.markRollbackOnly(cause);
  }

  private selectMethods(withList?: WithSubquery[]) {
    const { dialect, session } = this.getInternals();
    return createDuckDBSelectMethods(session, dialect, withList);
  }

  override with(
    ...queries: WithSubquery[]
  ): ReturnType<PgAsyncTransaction<DuckDBQueryResultHKT, TRelations>['with']> {
    return {
      ...super.with(...queries),
      ...this.selectMethods(queries),
    } as unknown as ReturnType<
      PgAsyncTransaction<DuckDBQueryResultHKT, TRelations>['with']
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

  override selectDistinct(): PgAsyncSelectBuilder<undefined>;
  override selectDistinct<TSelection extends SelectedFields>(
    fields: TSelection
  ): PgAsyncSelectBuilder<TSelection>;
  override selectDistinct(
    fields?: SelectedFields
  ): PgAsyncSelectBuilder<SelectedFields | undefined> {
    return this.selectMethods().selectDistinct(fields);
  }

  override selectDistinctOn(
    on: (PgColumn | SQLWrapper)[]
  ): PgAsyncSelectBuilder<undefined>;
  override selectDistinctOn<TSelection extends SelectedFields>(
    on: (PgColumn | SQLWrapper)[],
    fields: TSelection
  ): PgAsyncSelectBuilder<TSelection>;
  override selectDistinctOn(
    on: (PgColumn | SQLWrapper)[],
    fields?: SelectedFields
  ): PgAsyncSelectBuilder<SelectedFields | undefined> {
    return this.selectMethods().selectDistinctOn(on, fields);
  }

  override rollback(): never {
    throw new TransactionRollbackError();
  }

  /**
   * DuckDB has no SET TRANSACTION statement. Drizzle's version would send one,
   * so this override rejects any config and resolves when none is given.
   */
  override async setTransaction(config?: PgTransactionConfig): Promise<void> {
    assertNoTransactionConfig(config);
  }

  /** Stream a query inside this transaction. See `db.executeBatches()`. */
  executeBatches<TRow>(
    query: TypedRowsQuery<TRow>,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<TRow[], void, void>;
  executeBatches<T extends RowData = RowData>(
    query: SQLWrapper | string,
    options?: ExecuteInBatchesOptions
  ): AsyncGenerator<GenericRowData<T>[], void, void>;
  executeBatches(
    query: SQLWrapper | string,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<unknown[], void, void> {
    return this.getInternals().session.executeBatches(query, options);
  }

  /** Stream positional rows. See `db.executeBatchesRaw()`. */
  executeBatchesRaw(
    query: SQLWrapper | string,
    options: ExecuteInBatchesOptions = {}
  ): AsyncGenerator<ExecuteBatchesRawChunk, void, void> {
    return this.getInternals().session.executeBatchesRaw(query, options);
  }

  /** Read a result as columns. See `db.executeArrow()`. */
  executeArrow(query: SQLWrapper | string): Promise<unknown> {
    return this.getInternals().session.executeArrow(query);
  }

  /** Append rows inside this transaction. See `db.appendRows()`. */
  appendRows<TTable extends PgTable>(
    table: TTable,
    rows: readonly InferInsertModel<TTable>[]
  ): Promise<number> {
    return this.getInternals().session.appendRows(table, rows);
  }

  override async transaction<T>(
    transaction: (tx: DuckDBTransaction<TRelations>) => Promise<T>
  ): Promise<T> {
    const internals = this.getInternals();
    internals.session.assertTransactionActive();
    const savepoint = `drizzle_savepoint_${this.nestedIndex + 1}`;
    const savepointSql = sql.raw(`savepoint ${savepoint}`);
    const releaseSql = sql.raw(`release savepoint ${savepoint}`);
    const rollbackSql = sql.raw(`rollback to savepoint ${savepoint}`);

    const nestedTx = new DuckDBTransaction<TRelations>(
      internals.dialect,
      internals.session,
      this._.relations,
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
    transaction: (tx: DuckDBTransaction<TRelations>) => Promise<T>,
    nestedTx: DuckDBTransaction<TRelations>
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
  type: GenericTableData<Assume<PgRawRow<this['row']>, RowData>>;
}
