import { is } from 'drizzle-orm/entity';
import {
  sql,
  Subquery,
  type GetColumnData,
  type SQLWrapper,
} from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { PgViewBase } from 'drizzle-orm/pg-core/view-base';
import type { SelectedFields } from 'drizzle-orm/pg-core/query-builders';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import type { AnyRelations, EmptyRelations } from 'drizzle-orm/relations';
import { SQL, isSQLWrapper } from 'drizzle-orm/sql/sql';
import { Column, getColumnTable, getTableName } from 'drizzle-orm';
import type { DuckDBDatabase } from './driver.ts';
import { assignOwnProperty } from './own-property.ts';
import type { DuckDBTransaction } from './session.ts';
import { resolveFieldDecoder } from './sql/result-mapper.ts';

/** `count(*)` or `count(expr)` as a number. A raw count is a bigint. */
export const countN = (expr: SQLWrapper = sql`*`) =>
  sql<number>`count(${expr})`.mapWith(Number);

/**
 * `sum(expr)` as a number. Drizzle's `sum()` returns a string. Without rows,
 * or when every value is NULL, the result is null, as in SQL. Use
 * `coalesce` in SQL when you need 0.
 */
export const sumN = (expr: SQLWrapper) =>
  sql<number>`sum(${expr})`.mapWith(Number);

/** `avg(expr)` as a number, or null without rows. */
export const avgN = (expr: SQLWrapper) =>
  sql<number>`avg(${expr})`.mapWith(Number);

/** `sum(distinct expr)` as a number, or null without rows. */
export const sumDistinctN = (expr: SQLWrapper) =>
  sql<number>`sum(distinct ${expr})`.mapWith(Number);

/** Drizzle column types whose SQL type is DECIMAL or NUMERIC. */
function isDecimalColumn(expr: SQLWrapper): boolean {
  if (!is(expr, Column)) return false;
  return /^\s*(?:numeric|decimal)\b/i.test(expr.getSQLType());
}

/**
 * Interpolated percentile as a number, such as `percentileCont(0.9, t.ms)`.
 *
 * DuckDB keeps a DECIMAL column's scale in PERCENTILE_CONT, so the median of
 * 1.10 and 2.25 is 1.67. DECIMAL columns are read as DOUBLE to interpolate
 * like Postgres. Other expressions pass through, because DuckDB cannot cast
 * TIMESTAMP or DATE to DOUBLE. Cast a DECIMAL SQL expression yourself.
 */
export const percentileCont = (p: number, expr: SQLWrapper) =>
  sql<number>`percentile_cont(${p}) within group (order by ${
    isDecimalColumn(expr) ? sql`CAST(${expr} AS DOUBLE)` : expr
  })`.mapWith(Number);

/** `percentileCont(0.5, expr)`. */
export const median = (expr: SQLWrapper) => percentileCont(0.5, expr);

/**
 * any_value() returns a value of its argument's type, so it decodes the way
 * the argument does: a column keeps its decoder, as in a plain select. The
 * alias of an aliased field names the selection, so it is left out here.
 */
export function anyValue<TColumn extends AnyPgColumn>(
  expr: TColumn
): SQL<GetColumnData<TColumn>>;
export function anyValue<T = unknown>(expr: SQLWrapper): SQL<T>;
export function anyValue(expr: SQLWrapper): SQL {
  const inner = is(expr, SQL.Aliased) ? expr.sql : expr;
  return sql`any_value(${inner})`.mapWith(resolveFieldDecoder(inner));
}

type LanceSqlArgument =
  SQLWrapper | string | number | boolean | readonly unknown[];

export interface LanceVectorSearchOptions {
  k?: number;
  useIndex?: boolean;
  nprobs?: number;
  refineFactor?: number;
  prefilter?: boolean;
  explainVerbose?: boolean;
}

export interface LanceFtsOptions {
  k?: number;
  prefilter?: boolean;
}

export interface LanceHybridSearchOptions {
  k?: number;
  nprobs?: number;
  refineFactor?: number;
  prefilter?: boolean;
  useIndex?: boolean;
  alpha?: number;
  oversampleFactor?: number;
}

type LanceNamedParamSpec<TOptions> = {
  key: keyof TOptions;
  sqlName: string;
};

function lanceNamedParams<TOptions extends object>(
  options: TOptions | undefined,
  specs: LanceNamedParamSpec<TOptions>[]
): SQL {
  if (!options) {
    return sql``;
  }

  const chunks: SQL[] = [];
  for (const { key, sqlName } of specs) {
    const value = options[key];
    if (value !== undefined) {
      chunks.push(sql`${sql.raw(sqlName)} = ${value}`);
    }
  }

  return chunks.length > 0 ? sql`, ${sql.join(chunks, sql`, `)}` : sql``;
}

function lanceArg(value: LanceSqlArgument): SQLWrapper {
  return isSQLWrapper(value) ? value : sql.param(value);
}

const lanceVectorSearchOptions: LanceNamedParamSpec<LanceVectorSearchOptions>[] =
  [
    { key: 'k', sqlName: 'k' },
    { key: 'useIndex', sqlName: 'use_index' },
    { key: 'nprobs', sqlName: 'nprobs' },
    { key: 'refineFactor', sqlName: 'refine_factor' },
    { key: 'prefilter', sqlName: 'prefilter' },
    { key: 'explainVerbose', sqlName: 'explain_verbose' },
  ];

const lanceFtsOptions: LanceNamedParamSpec<LanceFtsOptions>[] = [
  { key: 'k', sqlName: 'k' },
  { key: 'prefilter', sqlName: 'prefilter' },
];

const lanceHybridSearchOptions: LanceNamedParamSpec<LanceHybridSearchOptions>[] =
  [
    { key: 'k', sqlName: 'k' },
    { key: 'nprobs', sqlName: 'nprobs' },
    { key: 'refineFactor', sqlName: 'refine_factor' },
    { key: 'prefilter', sqlName: 'prefilter' },
    { key: 'useIndex', sqlName: 'use_index' },
    { key: 'alpha', sqlName: 'alpha' },
    { key: 'oversampleFactor', sqlName: 'oversample_factor' },
  ];

export function lanceVectorSearch(
  table: LanceSqlArgument,
  vectorColumn: LanceSqlArgument,
  queryVector: LanceSqlArgument,
  options?: LanceVectorSearchOptions
): SQL {
  return sql`lance_vector_search(${lanceArg(table)}, ${lanceArg(
    vectorColumn
  )}, ${lanceArg(queryVector)}${lanceNamedParams(
    options,
    lanceVectorSearchOptions
  )})`;
}

export function lanceFts(
  table: LanceSqlArgument,
  textColumn: LanceSqlArgument,
  queryText: LanceSqlArgument,
  options?: LanceFtsOptions
): SQL {
  return sql`lance_fts(${lanceArg(table)}, ${lanceArg(textColumn)}, ${lanceArg(
    queryText
  )}${lanceNamedParams(options, lanceFtsOptions)})`;
}

export function lanceHybridSearch(
  table: LanceSqlArgument,
  vectorColumn: LanceSqlArgument,
  queryVector: LanceSqlArgument,
  textColumn: LanceSqlArgument,
  queryText: LanceSqlArgument,
  options?: LanceHybridSearchOptions
): SQL {
  return sql`lance_hybrid_search(${lanceArg(table)}, ${lanceArg(
    vectorColumn
  )}, ${lanceArg(queryVector)}, ${lanceArg(textColumn)}, ${lanceArg(
    queryText
  )}${lanceNamedParams(options, lanceHybridSearchOptions)})`;
}

type PartitionOrder =
  | {
      partitionBy?: SQLWrapper | SQLWrapper[];
      orderBy?: SQLWrapper | SQLWrapper[];
    }
  | undefined;

function normalizeArray<T>(value?: T | T[]): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function overClause(options?: PartitionOrder) {
  const partitions = normalizeArray(options?.partitionBy);
  const orders = normalizeArray(options?.orderBy);

  const chunks: SQLWrapper[] = [];

  if (partitions.length > 0) {
    chunks.push(sql`partition by ${sql.join(partitions, sql`, `)}`);
  }

  if (orders.length > 0) {
    chunks.push(sql`order by ${sql.join(orders, sql`, `)}`);
  }

  // Window functions need an OVER clause even without partitions or orders.
  if (chunks.length === 0) {
    return sql`over ()`;
  }

  return sql`over (${sql.join(chunks, sql` `)})`;
}

/** `row_number()`. Example: `rowNumber({ partitionBy: t.user, orderBy: t.at })`. */
export const rowNumber = (options?: PartitionOrder) =>
  sql<number>`row_number() ${overClause(options)}`.mapWith(Number);

/** `rank()`: tied rows share a rank and leave a gap after it. */
export const rank = (options?: PartitionOrder) =>
  sql<number>`rank() ${overClause(options)}`.mapWith(Number);

/** `dense_rank()`: tied rows share a rank without a gap. */
export const denseRank = (options?: PartitionOrder) =>
  sql<number>`dense_rank() ${overClause(options)}`.mapWith(Number);

/**
 * The value `offset` rows earlier in the window, or `defaultValue`. Write a
 * constant default as SQL, such as sql`0`.
 */
export const lag = <T = unknown>(
  expr: SQLWrapper,
  offset = 1,
  defaultValue?: SQLWrapper,
  options?: PartitionOrder
) =>
  defaultValue
    ? sql<T>`lag(${expr}, ${offset}, ${defaultValue}) ${overClause(options)}`
    : sql<T>`lag(${expr}, ${offset}) ${overClause(options)}`;

/** The value `offset` rows later in the window. See `lag()`. */
export const lead = <T = unknown>(
  expr: SQLWrapper,
  offset = 1,
  defaultValue?: SQLWrapper,
  options?: PartitionOrder
) =>
  defaultValue
    ? sql<T>`lead(${expr}, ${offset}, ${defaultValue}) ${overClause(options)}`
    : sql<T>`lead(${expr}, ${offset}) ${overClause(options)}`;

type ValueExpr = SQL | SQL.Aliased | AnyPgColumn;
type GroupKey = ValueExpr;
type MeasureMap = Record<string, ValueExpr>;
type NonAggMap = Record<string, ValueExpr>;

function keyAlias(key: SQLWrapper, fallback: string): string {
  if (is(key, SQL.Aliased)) {
    return key.fieldAlias ?? fallback;
  }
  if (is(key, Column)) {
    return `${getTableName(getColumnTable(key))}.${key.name}`;
  }
  return fallback;
}

export type OlapDatabase<TRelations extends AnyRelations = EmptyRelations> =
  DuckDBDatabase<TRelations> | DuckDBTransaction<TRelations>;

/** Group keys that leave the row type open: none yet, or an array. */
type UntypedKeys = undefined | readonly GroupKey[];

/**
 * The rows of an OLAP query. Named group keys give a typed row. With an array
 * of keys the result names exist only at runtime, so rows stay `any`.
 */
export type OlapRows<TKeys, TNonAggregates, TMeasures> =
  TKeys extends UntypedKeys
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      any
    : Promise<SelectResultFields<TKeys & TNonAggregates & TMeasures>[]>;

export class OlapBuilder<
  TRelations extends AnyRelations = EmptyRelations,
  TKeys extends Record<string, GroupKey> | UntypedKeys = undefined,
  TNonAggregates extends NonAggMap = {},
  TMeasures extends MeasureMap = {},
> {
  private source?: PgTable | Subquery | PgViewBase | SQL;
  private keys: [alias: string, key: GroupKey][] = [];
  private measureMap: MeasureMap = {};
  private nonAggregates: NonAggMap = {};
  private wrapNonAggWithAnyValue = false;
  private orderByClauses: ValueExpr[] = [];

  constructor(private db: OlapDatabase<TRelations>) {}

  /** This builder, seen with the types a setter just added. */
  private typed<TBuilder>(): TBuilder {
    return this as unknown as TBuilder;
  }

  /** The table, view, subquery or SQL source to aggregate. */
  from(source: PgTable | Subquery | PgViewBase | SQL): this {
    this.source = source;
    return this;
  }

  /**
   * The dimensions to group by. Name them for typed rows with those keys:
   * `groupBy({ region: sales.region })`. An array names columns
   * `table.column` in the result, and its rows are untyped.
   */
  groupBy<TNewKeys extends Record<string, GroupKey> | readonly GroupKey[]>(
    keys: TNewKeys
  ): OlapBuilder<TRelations, TNewKeys, TNonAggregates, TMeasures> {
    this.keys = Array.isArray(keys)
      ? keys.map((key: GroupKey, idx) => [keyAlias(key, `key_${idx}`), key])
      : Object.entries(keys as Record<string, GroupKey>);
    return this.typed();
  }

  /** The aggregates to compute, by result key. */
  measures<TNewMeasures extends MeasureMap>(
    measures: TNewMeasures
  ): OlapBuilder<TRelations, TKeys, TNonAggregates, TNewMeasures> {
    this.measureMap = measures;
    return this.typed();
  }

  /**
   * Extra columns that are not group keys. `{ anyValue: true }` wraps each in
   * `any_value()`, which DuckDB needs unless the column depends on the keys.
   */
  selectNonAggregates<TNewFields extends NonAggMap>(
    fields: TNewFields,
    options: { anyValue?: boolean } = {}
  ): OlapBuilder<TRelations, TKeys, TNewFields, TMeasures> {
    this.nonAggregates = fields;
    this.wrapNonAggWithAnyValue = options.anyValue ?? false;
    return this.typed();
  }

  orderBy(...clauses: ValueExpr[]): this {
    this.orderByClauses = clauses;
    return this;
  }

  /**
   * The select query, to extend with `.limit()`, `.having()` or `.toSQL()`.
   * Its type is `any`, because the selection is built at runtime. Use `run()`
   * for typed rows.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  build(): any {
    if (!this.source) {
      throw new Error('olap: .from() is required');
    }
    if (this.keys.length === 0) {
      throw new Error('olap: .groupBy() is required');
    }
    if (Object.keys(this.measureMap).length === 0) {
      throw new Error('olap: .measures() is required');
    }

    const selection: Record<string, ValueExpr> = {};
    const owners = new Map<string, string>();
    // A repeated name would silently replace an earlier field, for example a
    // measure named like a group key would drop the key from the result.
    const add = (alias: string, expr: ValueExpr, owner: string) => {
      const previous = owners.get(alias);
      if (previous !== undefined) {
        throw new Error(
          `olap: ${owner} "${alias}" has the same name as ${previous}. Give it a different name.`
        );
      }
      owners.set(alias, `${owner} "${alias}"`);
      assignOwnProperty(selection, alias, expr);
    };

    this.keys.forEach(([alias, key]) => {
      add(alias, key, 'group key');
    });

    Object.entries(this.nonAggregates).forEach(([alias, expr]) => {
      add(
        alias,
        this.wrapNonAggWithAnyValue ? anyValue(expr) : expr,
        'non-aggregate'
      );
    });

    Object.entries(this.measureMap).forEach(([alias, expr]) => {
      add(alias, expr, 'measure');
    });

    // DuckDB matches a grouped expression by its text, where the same value has
    // a different parameter number, and reads an alias that is also a column
    // name as the column. The position in the select list names the key itself.
    const positions = Object.keys(selection);
    const groupBy = this.keys.map(([alias, key]) =>
      is(key, Column) ? key : sql.raw(String(positions.indexOf(alias) + 1))
    );

    // $dynamic() only widens the builder type so orderBy can be applied
    // conditionally. It returns the same builder at runtime.
    const query = this.db
      .select(selection as SelectedFields)
      .from(this.source)
      .groupBy(...groupBy)
      .$dynamic();

    return this.orderByClauses.length > 0
      ? query.orderBy(...this.orderByClauses)
      : query;
  }

  /** Run the query. Rows are typed when `groupBy()` got named keys. */
  run(): OlapRows<TKeys, TNonAggregates, TMeasures> {
    return this.build();
  }
}

/**
 * Build a grouped aggregate query.
 *
 * @example
 * const rows = await olap(db)
 *   .from(sales)
 *   .groupBy({ region: sales.region })
 *   .measures({ revenue: sumN(sales.total), orders: countN() })
 *   .run();
 * // { region: string; revenue: number; orders: number }[]
 */
export const olap = <TRelations extends AnyRelations = EmptyRelations>(
  db: OlapDatabase<TRelations>
) => new OlapBuilder<TRelations>(db);
