import {
  blobValue,
  DuckDBDataChunk,
  DuckDBDecimalValue,
  DuckDBMaterializedResult,
  DuckDBTimeValue,
  DuckDBTypeId,
  DuckDBVector,
  JSDuckDBValueConverter,
  JsonDuckDBValueConverter,
  listValue,
  TIMESTAMPTZ,
  timestampTZValue,
  timestampValue,
  type DuckDBArrayType,
  type DuckDBConnection,
  type DuckDBInstance,
  type DuckDBListType,
  type DuckDBMapType,
  type DuckDBStructType,
  type DuckDBType,
  type DuckDBUnionType,
  type DuckDBValue,
  type DuckDBValueConverter,
  type JS,
} from '@duckdb/node-api';
import {
  DUCKDB_VALUE_MARKER,
  assertHugeIntRange,
  type AnyDuckDBValueWrapper,
  typedNodeApiParam,
  withNodeApiItemTypeHint,
  wrapperToNodeApiValue,
} from './value-wrappers.ts';
import { isPgArrayLiteral, parsePgArrayLiteral } from './array-literals.ts';
import type { PgDuckClient, PgDuckField, PgDuckQueryResult } from './pgduck.ts';
import { assignOwnProperty } from './own-property.ts';
import {
  dateToMicros,
  rememberDroppedMicros,
  TIMESTAMP_INFINITY_MICROS,
} from './time.ts';
import {
  readChunkRows,
  readChunkObjects,
  readChunkColumns,
  type ColumnValueConverter,
  type DataChunkLike,
  type ResultChunks,
  decimalText,
  singleChunk,
} from './sql/chunk-reader.ts';

export type DuckDBExecutionClient = DuckDBConnection | PgDuckClient;
export type DuckDBClientLike = DuckDBExecutionClient | DuckDBConnectionPool;
export type RowData = Record<string, unknown>;

export interface DuckDBConnectionPool {
  acquire(): Promise<DuckDBExecutionClient>;
  release(connection: DuckDBExecutionClient): void | Promise<void>;
  /**
   * Close a leased connection instead of returning it, for example when it
   * may still be inside a transaction. Pools without it get `release()`.
   */
  discard?(connection: DuckDBExecutionClient): Promise<void> | void;
  close?(): Promise<void> | void;
}

export function isPool(
  client: DuckDBClientLike
): client is DuckDBConnectionPool {
  return typeof (client as DuckDBConnectionPool).acquire === 'function';
}

export interface ExecuteClientOptions {
  /** Return DECIMAL values as exact strings, including nested values. */
  decimalMode?: 'number' | 'string';
  /**
   * Read top-level DECIMAL columns as exact strings instead of doubles. The
   * result lists those columns in `exactDecimalColumns`. 'lists' does the
   * same for the items of LIST and ARRAY columns.
   */
  exactDecimals?: boolean | 'lists';
  /** How a bare Date parameter binds. Defaults to a naive UTC TIMESTAMP. */
  dateParams?: DateParamType;
}

/**
 * The DuckDB type of a bare `Date` parameter, one that reaches the driver
 * without a column type, as in sql`${new Date()}`. 'timestamp' binds its UTC
 * wall time as a naive TIMESTAMP. 'timestamptz' binds the instant, which
 * compares correctly with TIMESTAMPTZ values in any session TimeZone.
 */
export type DateParamType = 'timestamp' | 'timestamptz';

export type ExecuteArraysResult = {
  columns: string[];
  rows: unknown[][];
  /** Indexes of DECIMAL columns read as exact strings (see exactDecimals). */
  exactDecimalColumns?: number[];
};

type MaterializedRows = ExecuteArraysResult;

type ResultColumnsLike = {
  columnNames: () => string[];
  deduplicatedColumnNames?: () => string[];
};

type ResultTypeMetadataLike = ResultColumnsLike & {
  columnCount?: number;
  columnName?: (columnIndex: number) => string;
  columnTypeId?: (columnIndex: number) => number;
  columnType?: (columnIndex: number) => DuckDBType;
};

type ResultJsonRowsLike = {
  getRowsJson?: () => Promise<unknown[][] | undefined>;
  getColumnsObjectJson?: () => Promise<unknown>;
};

type ResultChunksLike = {
  fetchAllChunks?: () => Promise<DataChunkLike[]>;
  fetchChunk?: () => Promise<DataChunkLike | null>;
};

type ClosableResource = {
  close?: () => Promise<void> | void;
  closeSync?: () => void;
  end?: () => Promise<void> | void;
};

type DisconnectableResource = ClosableResource & {
  disconnectSync?: () => void;
};

interface PreferredResultReader<T> {
  readDefault: () => Promise<T>;
  readPreferred?: () => Promise<T>;
  wrapError: (error: unknown) => Error;
}

export interface PrepareParamsOptions {
  rejectStringArrayLiterals?: boolean;
  warnOnStringArrayLiteral?: () => void;
  /** Indexes of params bound to non-array columns. They are never coerced. */
  scalarParamIndexes?: ReadonlySet<number>;
}

async function readPreferredResult<T>({
  readDefault,
  readPreferred,
  wrapError,
}: PreferredResultReader<T>): Promise<T> {
  if (readPreferred) {
    try {
      return await readPreferred();
    } catch {
      // Fall back when precision-preserving materialization is unavailable.
    }
  }

  try {
    return await readDefault();
  } catch (error) {
    throw wrapError(error);
  }
}

function isPgDuckClient(client: DuckDBExecutionClient): client is PgDuckClient {
  return typeof (client as PgDuckClient).query === 'function';
}

export function isNodeApiConnection(
  client: DuckDBClientLike
): client is DuckDBConnection {
  return typeof (client as DuckDBConnection).run === 'function';
}

/*
 * DuckDB closes a connection's open streaming result when the connection runs
 * another query, and node-api then reports a normal end of stream. Streams
 * mark their connection so any other query on it fails instead of cutting the
 * stream short. The same bookkeeping lets close() tell which connections have
 * a query in flight.
 */
const streamingConnections = new WeakSet<object>();
const activeOperationCounts = new WeakMap<object, number>();
const closingConnections = new WeakSet<object>();

const STREAMING_CONNECTION_MESSAGE =
  'This connection is streaming a result from executeBatches(). Finish or break the stream before running another query on the same connection.';
const CLOSING_CONNECTION_MESSAGE =
  'DuckDB connection is closed. The query was interrupted or not started because the connection or its pool was closed.';

/** How long close() waits for interrupted queries to settle. */
const CLOSE_DRAIN_TIMEOUT_MS = 5_000;
const CLOSE_DRAIN_POLL_MS = 10;

function assertConnectionAvailable(connection: DuckDBConnection): void {
  if (closingConnections.has(connection)) {
    throw new Error(CLOSING_CONNECTION_MESSAGE);
  }
  if (streamingConnections.has(connection)) {
    throw new Error(STREAMING_CONNECTION_MESSAGE);
  }
}

function beginOperation(connection: DuckDBConnection): void {
  assertConnectionAvailable(connection);
  activeOperationCounts.set(
    connection,
    (activeOperationCounts.get(connection) ?? 0) + 1
  );
}

function endOperation(connection: DuckDBConnection): void {
  const remaining = (activeOperationCounts.get(connection) ?? 1) - 1;
  if (remaining > 0) {
    activeOperationCounts.set(connection, remaining);
  } else {
    activeOperationCounts.delete(connection);
  }
}

async function runNodeApiOperation<T>(
  connection: DuckDBConnection,
  operation: () => Promise<T>
): Promise<T> {
  beginOperation(connection);
  try {
    return await operation();
  } finally {
    endOperation(connection);
  }
}

function isClientConnectionBusy(connection: object): boolean {
  return activeOperationCounts.has(connection);
}

/**
 * Mark a connection as closing and interrupt its running query, if any. New
 * queries on it fail. Queries in flight reject with DuckDB's interrupt error.
 */
function interruptClientConnection(connection: DuckDBExecutionClient): void {
  if (!isNodeApiConnection(connection)) {
    return;
  }

  closingConnections.add(connection);
  if (isClientConnectionBusy(connection)) {
    try {
      (connection as { interrupt?: () => void }).interrupt?.();
    } catch {
      // The connection may already be gone. close() handles the rest.
    }
  }
}

/**
 * Interrupt a closing connection until its queries settle or the timeout
 * passes. DuckDB drops an interrupt that arrives before a query starts, so it
 * is sent again while the connection stays busy.
 */
async function waitForClientConnectionIdle(
  connection: DuckDBExecutionClient,
  timeoutMs: number = CLOSE_DRAIN_TIMEOUT_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isClientConnectionBusy(connection) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CLOSE_DRAIN_POLL_MS));
    interruptClientConnection(connection);
  }
}

async function withConnection<T>(
  client: DuckDBClientLike,
  callback: (connection: DuckDBExecutionClient) => Promise<T>
): Promise<T> {
  if (!isPool(client)) {
    return await callback(client);
  }

  const connection = await client.acquire();
  try {
    return await callback(connection);
  } finally {
    await client.release(connection);
  }
}

async function* withConnectionStream<T>(
  client: DuckDBClientLike,
  callback: (connection: DuckDBExecutionClient) => AsyncGenerator<T, void, void>
): AsyncGenerator<T, void, void> {
  if (!isPool(client)) {
    yield* callback(client);
    return;
  }

  const connection = await client.acquire();
  try {
    yield* callback(connection);
  } finally {
    await client.release(connection);
  }
}

export function prepareParams(
  params: unknown[],
  options: PrepareParamsOptions = {}
): unknown[] {
  let preparedParams = params;

  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    if (
      typeof param === 'string' &&
      param.length > 0 &&
      !options.scalarParamIndexes?.has(index)
    ) {
      const trimmed = param.trim();

      // An empty list has no item type to bind with, and '{}' is far more
      // often an empty JSON object, so it stays text. The session binds an
      // empty pg-core array column value as '[]' before this point.
      if (trimmed && isPgArrayLiteral(trimmed) && !/^\{\s*\}$/.test(trimmed)) {
        if (options.rejectStringArrayLiterals) {
          throw new Error(
            'Stringified array literals are not supported. Use duckDbList()/duckDbArray() or pass native arrays.'
          );
        }

        if (options.warnOnStringArrayLiteral) {
          options.warnOnStringArrayLiteral();
        }
        const nextValue = parsePgArrayLiteral(trimmed);
        if (nextValue !== param) {
          if (preparedParams === params) {
            preparedParams = params.slice();
          }
          preparedParams[index] = nextValue;
        }
      }
    }
  }

  return preparedParams;
}

/**
 * Convert a value to DuckDB Node API value.
 * Handles wrapper types and plain values for backward compatibility.
 * Optimized for the common case (primitives) in the hot path.
 *
 * `typeHint` is the declared type of the value when it is an item of a
 * wrapper with an element type. A Date bound to TIMESTAMPTZ becomes a
 * TIMESTAMPTZ value, so DuckDB does not read it in the session time zone.
 */
function toNodeApiValue(value: unknown, typeHint?: DuckDBType): DuckDBValue {
  // Fast path 1: null/undefined
  if (value == null) return null;

  // Fast path 2: primitives (most common)
  const t = typeof value;
  if (typeof value === 'bigint') {
    // Items of a TIME list or map read as microseconds.
    if (typeHint?.typeId === DuckDBTypeId.TIME)
      return new DuckDBTimeValue(value);
    assertHugeIntRange(value);
    return value;
  }
  if (t === 'string' || t === 'number' || t === 'boolean') {
    return value as DuckDBValue;
  }

  // Fast path 3: pre-wrapped DuckDB value (Symbol check ~2-3ns)
  if (t === 'object' && DUCKDB_VALUE_MARKER in (value as object)) {
    return wrapperToNodeApiValue(
      value as AnyDuckDBValueWrapper,
      toNodeApiValue
    );
  }

  // Legacy path: plain arrays (backward compatibility)
  if (Array.isArray(value)) {
    const itemType =
      typeHint?.typeId === DuckDBTypeId.LIST ||
      typeHint?.typeId === DuckDBTypeId.ARRAY
        ? (typeHint as DuckDBListType | DuckDBArrayType).valueType
        : undefined;
    return withNodeApiItemTypeHint(
      listValue(value.map((inner) => toNodeApiValue(inner, itemType))),
      itemType
    );
  }

  // Date conversion to timestamp. A bare Date binds as a naive UTC TIMESTAMP.
  if (value instanceof Date) {
    const millis = value.getTime();
    if (Number.isNaN(millis)) {
      throw new Error('Invalid Date parameter: cannot bind an invalid Date');
    }
    const micros = dateToMicros(value);
    return typeHint?.typeId === DuckDBTypeId.TIMESTAMP_TZ
      ? timestampTZValue(micros)
      : timestampValue(micros);
  }

  if (value instanceof Uint8Array) {
    // node-api expects a plain Uint8Array, as blob wrappers pass it.
    return blobValue(value instanceof Buffer ? new Uint8Array(value) : value);
  }

  // node-api reports plain objects as "Cannot create values of type ANY".
  if (Object.getPrototypeOf(value) === Object.prototype) {
    throw new Error(
      'Cannot bind a plain object as a query parameter. Use a duckDbStruct(), duckDbMap() or duckDbJson() column, wrap it with wrapStruct() or wrapJson(), or pass JSON.stringify(value).'
    );
  }

  // Fallback for unknown objects, such as node-api value instances
  return value as DuckDBValue;
}

type NodeApiParams = {
  values: DuckDBValue[] | undefined;
  /**
   * Explicit bind types, as a sparse array. node-api infers the type of a
   * param whose entry is empty.
   */
  types: DuckDBType[] | undefined;
};

const NO_NODE_API_PARAMS: NodeApiParams = {
  values: undefined,
  types: undefined,
};

function toNodeApiParams(
  params: unknown[],
  dateParams?: DateParamType
): NodeApiParams {
  if (params.length === 0) {
    return NO_NODE_API_PARAMS;
  }
  const dateType = dateParams === 'timestamptz' ? TIMESTAMPTZ : undefined;

  const values: DuckDBValue[] = new Array(params.length);
  let types: DuckDBType[] | undefined;

  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    const value = toNodeApiValue(
      param,
      dateType && param instanceof Date ? dateType : undefined
    );
    values[index] = value;

    // Primitives other than integers outside int32 bind correctly as they are.
    if (
      value !== null &&
      (typeof value === 'object' ||
        (typeof value === 'number' &&
          Number.isInteger(value) &&
          (value > 2_147_483_647 || value < -2_147_483_648)))
    ) {
      const typed = typedNodeApiParam(value);
      if (typed) {
        values[index] = typed.value;
        types ??= new Array(params.length);
        types[index] = typed.type;
      }
    }
  }

  return { values, types };
}

function wrapperToPgDuckValue(wrapper: AnyDuckDBValueWrapper): unknown {
  switch (wrapper.kind) {
    case 'list':
    case 'array':
      return wrapper.data.map((item) => toPgDuckValue(item));
    case 'struct':
    case 'map':
      return Object.fromEntries(
        Object.entries(wrapper.data).map(([key, value]) => [
          key,
          toPgDuckValue(value),
        ])
      );
    case 'json':
      return JSON.stringify(wrapper.data);
    case 'timestamp':
      // node-postgres sends a Date in local time with an offset, which a
      // naive TIMESTAMP drops. ISO text in UTC matches the native path.
      return wrapper.data instanceof Date
        ? wrapper.data.toISOString()
        : wrapper.data;
    case 'blob':
      return wrapper.data instanceof Buffer
        ? wrapper.data
        : Buffer.from(wrapper.data);
    default: {
      const _exhaustive: never = wrapper;
      throw new Error(
        `Unknown wrapper kind: ${(_exhaustive as AnyDuckDBValueWrapper).kind}`
      );
    }
  }
}

function toPgDuckValue(value: unknown): unknown {
  if (value == null) return null;

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    value instanceof Date
  ) {
    return value;
  }

  if (typeof value === 'object' && DUCKDB_VALUE_MARKER in value) {
    return wrapperToPgDuckValue(value as AnyDuckDBValueWrapper);
  }

  if (Array.isArray(value)) {
    return value.map((item) => toPgDuckValue(item));
  }

  if (value instanceof Uint8Array) {
    return value instanceof Buffer ? value : Buffer.from(value);
  }

  return value;
}

function toPgDuckValues(params: unknown[]): unknown[] {
  return params.map((param) => toPgDuckValue(param));
}

function deduplicateColumns(columns: string[]): string[] {
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  let deduplicated: string[] | undefined;
  // A suffixed name must not take a name the query selects explicitly, such
  // as `a_1` in `select 1 as a, 2 as a, 3 as a_1`.
  let original: Set<string> | undefined;

  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index] as string;
    let candidate = column;

    if (used.has(candidate)) {
      original ??= new Set(columns);
      let suffix = nextSuffix.get(column) ?? 1;
      do {
        candidate = `${column}_${suffix}`;
        suffix += 1;
      } while (used.has(candidate) || original.has(candidate));

      nextSuffix.set(column, suffix);
      deduplicated ??= columns.slice();
      deduplicated[index] = candidate;
    }

    used.add(candidate);
  }

  return deduplicated ?? columns;
}

function normalizeDeduplicatedColumns(
  columns: string[],
  deduplicatedColumns: string[]
): string[] {
  if (columns.length !== deduplicatedColumns.length) {
    return deduplicateColumns(deduplicatedColumns);
  }

  const normalized = deduplicatedColumns.map((column, index) => {
    const original = columns[index];
    if (column === original) {
      return column;
    }

    // node-api names duplicates `a:1`. Restore the name and let
    // deduplicateColumns pick a `_N` suffix no selected column uses.
    const duplicatePrefix = `${original}:`;
    if (
      column.startsWith(duplicatePrefix) &&
      /^\d+$/.test(column.slice(duplicatePrefix.length))
    ) {
      return original as string;
    }

    return column;
  });

  return deduplicateColumns(normalized);
}

function resolveResultColumns(result: ResultColumnsLike): string[] {
  const columns = result.columnNames();
  // node-api's deduplicatedColumnNames() fetches every name again.
  if (columns.length < 2 || new Set(columns).size === columns.length) {
    return columns;
  }

  if (typeof result.deduplicatedColumnNames === 'function') {
    return normalizeDeduplicatedColumns(
      columns,
      result.deduplicatedColumnNames()
    );
  }

  return deduplicateColumns(columns);
}

function isUnsupportedNodeApiTypeError(error: unknown): boolean {
  return (
    error instanceof Error && /^Unexpected type id: \d+/.test(error.message)
  );
}

// The 1.4 peer's enum lacks VARIANT, and 1.x lacks TIMESTAMP_TZ_NS.
const VARIANT = 41 as DuckDBTypeId;
const TIMESTAMP_TZ_NS = 42 as DuckDBTypeId;
const JSON_RESULT_TYPE_IDS = new Set([
  DuckDBTypeId.TIMESTAMP_NS,
  DuckDBTypeId.TIME_TZ,
  39, // TIME_NS, absent from the 1.4 enum.
  TIMESTAMP_TZ_NS,
]);
const UNSUPPORTED_JS_RESULT_TYPE_IDS = new Set([
  0,
  40,
  VARIANT,
  TIMESTAMP_TZ_NS,
]);

function prefersJsonMaterialization(result: ResultTypeMetadataLike): boolean {
  const count = result.columnCount;
  if (typeof count !== 'number' || typeof result.columnTypeId !== 'function') {
    return false;
  }

  for (let columnIndex = 0; columnIndex < count; columnIndex += 1) {
    if (JSON_RESULT_TYPE_IDS.has(result.columnTypeId(columnIndex))) {
      return true;
    }
  }

  return false;
}

function findUnsupportedNodeApiColumns(
  result: ResultTypeMetadataLike
): string[] {
  if (
    typeof result.columnCount !== 'number' ||
    typeof result.columnName !== 'function' ||
    typeof result.columnTypeId !== 'function'
  ) {
    return [];
  }

  const unsupportedColumns: string[] = [];
  for (
    let columnIndex = 0;
    columnIndex < result.columnCount;
    columnIndex += 1
  ) {
    if (UNSUPPORTED_JS_RESULT_TYPE_IDS.has(result.columnTypeId(columnIndex))) {
      unsupportedColumns.push(result.columnName(columnIndex));
    }
  }

  return unsupportedColumns;
}

function wrapUnsupportedNodeApiTypeError(
  result: ResultTypeMetadataLike,
  error: unknown
): Error {
  if (!isUnsupportedNodeApiTypeError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }

  const unsupportedColumns = findUnsupportedNodeApiColumns(result);
  const columnsText =
    unsupportedColumns.length > 0
      ? ` for column${
          unsupportedColumns.length === 1 ? '' : 's'
        } ${unsupportedColumns.map((column) => `"${column}"`).join(', ')}`
      : '';

  const wrapped = new Error(
    `DuckDB returned a column type that @duckdb/node-api cannot materialize to JavaScript${columnsText}. Cast those columns to a supported representation before selecting them, for example CAST(col AS VARCHAR), variant_extract(...), ST_AsText(...), or ST_AsWKB(...).`
  );
  (wrapped as Error & { cause?: unknown }).cause = error;
  return wrapped;
}

const MAX_DATE_MILLIS = 8_640_000_000_000_000n;
const MAX_SAFE_MICROS = BigInt(Number.MAX_SAFE_INTEGER);
/** DuckDB stores `infinity` and `-infinity` dates as the int32 extremes. */
const DATE_INFINITY_DAYS = 2_147_483_647;

/**
 * node-api divides with truncation, which moves pre-1970 values with
 * sub-millisecond digits forward, sometimes into the next year. Floor instead,
 * and read infinite values as DuckDB's text rather than failing the query.
 */
function dateFromTimestampUnits(
  units: bigint,
  unitsPerMilli: bigint,
  typeName: string
): Date | string {
  if (units === TIMESTAMP_INFINITY_MICROS) return 'infinity';
  if (units === -TIMESTAMP_INFINITY_MICROS) return '-infinity';
  // Microseconds inside the safe integer range cover about 285 years either
  // side of 1970. Plain numbers are much cheaper there than bigint division.
  if (
    unitsPerMilli === 1000n &&
    units >= -MAX_SAFE_MICROS &&
    units <= MAX_SAFE_MICROS
  ) {
    const micros = Number(units);
    const wholeMillis = Math.floor(micros / 1000);
    const date = new Date(wholeMillis);
    const dropped = micros - wholeMillis * 1000;
    if (dropped !== 0) rememberDroppedMicros(date, dropped);
    return date;
  }
  let millis = units / unitsPerMilli;
  if (units % unitsPerMilli < 0n) millis -= 1n;
  if (millis < -MAX_DATE_MILLIS || millis > MAX_DATE_MILLIS) {
    throw new Error(`${typeName} value out of range for JS Date: ${units}`);
  }
  const date = new Date(Number(millis));
  if (unitsPerMilli === 1000n) {
    const dropped = units - millis * 1000n;
    if (dropped !== 0n) rememberDroppedMicros(date, Number(dropped));
  }
  return date;
}

const JSValueConverter: DuckDBValueConverter<JS> = (value, type, converter) => {
  if (value !== null && typeof value === 'object') {
    if (
      (type.typeId === DuckDBTypeId.TIMESTAMP ||
        type.typeId === DuckDBTypeId.TIMESTAMP_TZ) &&
      'micros' in value &&
      typeof value.micros === 'bigint'
    ) {
      return dateFromTimestampUnits(value.micros, 1000n, 'TIMESTAMP');
    }
    if (
      (type.typeId === DuckDBTypeId.TIMESTAMP_NS ||
        type.typeId === TIMESTAMP_TZ_NS) &&
      'nanos' in value &&
      typeof value.nanos === 'bigint'
    ) {
      return dateFromTimestampUnits(value.nanos, 1_000_000n, 'TIMESTAMP_NS');
    }
    // node-api throws for infinite dates. Read DuckDB's text, as for
    // infinite timestamps.
    if (type.typeId === DuckDBTypeId.DATE && 'days' in value) {
      if (value.days === DATE_INFINITY_DAYS) return 'infinity';
      if (value.days === -DATE_INFINITY_DAYS) return '-infinity';
    }
  }
  return JSDuckDBValueConverter(value, type, converter);
};

const FLOORED_TIMESTAMP_TYPE_IDS = new Set<DuckDBTypeId>([
  DuckDBTypeId.TIMESTAMP,
  DuckDBTypeId.TIMESTAMP_TZ,
  DuckDBTypeId.TIMESTAMP_NS,
  TIMESTAMP_TZ_NS,
  // Not floored, but its infinite values need the same converter.
  DuckDBTypeId.DATE,
  // A VARIANT can contain dates or timestamps without declaring them.
  VARIANT,
]);

function containsFlooredTimestamp(type: DuckDBType): boolean {
  if (FLOORED_TIMESTAMP_TYPE_IDS.has(type.typeId)) return true;
  switch (type.typeId) {
    case DuckDBTypeId.LIST:
    case DuckDBTypeId.ARRAY:
      return containsFlooredTimestamp(
        (type as DuckDBListType | DuckDBArrayType).valueType
      );
    case DuckDBTypeId.MAP: {
      const map = type as DuckDBMapType;
      return (
        containsFlooredTimestamp(map.keyType) ||
        containsFlooredTimestamp(map.valueType)
      );
    }
    case DuckDBTypeId.STRUCT:
      return (type as DuckDBStructType).entryTypes.some(
        containsFlooredTimestamp
      );
    case DuckDBTypeId.UNION:
      return (type as DuckDBUnionType).memberTypes.some(
        containsFlooredTimestamp
      );
    default:
      return false;
  }
}

/**
 * The JS converter for these chunks. JSValueConverter adds a call to every
 * value, so results without timestamps keep node-api's converter. Chunks that
 * do not expose their column types get the flooring converter.
 */
function jsConverterFor(
  chunk: DataChunkLike | undefined
): DuckDBValueConverter<JS> {
  const count = chunk?.columnCount;
  if (
    !chunk ||
    typeof count !== 'number' ||
    typeof chunk.getColumnVector !== 'function'
  ) {
    return JSValueConverter;
  }
  for (let index = 0; index < count; index += 1) {
    if (containsFlooredTimestamp(chunk.getColumnVector(index).type)) {
      return JSValueConverter;
    }
  }
  return JSDuckDBValueConverter;
}

/**
 * Nanosecond timestamps, TIME_TZ and TIME_NS read as DuckDB strings, which keep
 * the precision a JS value would lose. Every other column keeps its JS value,
 * so a column's shape does not depend on what else is selected. Nested values
 * use the JS converter, as they do in a result without such columns.
 */
const PerColumnValueConverter: ColumnValueConverter = Object.assign(
  ((value, type) =>
    JSON_RESULT_TYPE_IDS.has(type.typeId)
      ? JsonDuckDBValueConverter(value, type, JsonDuckDBValueConverter)
      : JSValueConverter(
          value,
          type,
          JSValueConverter
        )) as DuckDBValueConverter<JS>,
  { nestedConverter: () => JSValueConverter }
);

/** Fallback for nested values and clients without scaled decimal vectors. */
function exactDecimal(value: DuckDBValue): string | null {
  if (value === null) return null;
  return value instanceof DuckDBDecimalValue
    ? decimalText(value.value, value.scale)
    : String(value);
}

/**
 * Numeric columns request exact top-level values, and exact list items when
 * `lists` is set. String mode includes every nested value.
 */
function withExactDecimals(
  converter: DuckDBValueConverter<JS>,
  recursive = false,
  base: DuckDBValueConverter<JS> = JSValueConverter,
  lists = false
): DuckDBValueConverter<JS> {
  const nested: DuckDBValueConverter<JS> = (value, type) =>
    type.typeId === DuckDBTypeId.DECIMAL
      ? exactDecimal(value)
      : base(value, type, nested);
  const isNestedExact = (type: DuckDBType) =>
    (recursive || (lists && isDecimalList(type))) &&
    !JSON_RESULT_TYPE_IDS.has(type.typeId);
  const convert: DuckDBValueConverter<JS> = (value, type) =>
    type.typeId === DuckDBTypeId.DECIMAL
      ? exactDecimal(value)
      : isNestedExact(type)
        ? nested(value, type, nested)
        : converter(value, type, converter);
  return Object.assign(convert, {
    nestedConverter: (type: DuckDBType) =>
      isNestedExact(type)
        ? nested
        : ((converter as ColumnValueConverter).nestedConverter?.(type) ??
          converter),
  });
}

/** Whether a type is a LIST or ARRAY, at any depth, of DECIMAL items. */
function isDecimalList(type: DuckDBType): boolean {
  let item = type;
  while (
    item.typeId === DuckDBTypeId.LIST ||
    item.typeId === DuckDBTypeId.ARRAY
  ) {
    item = (item as DuckDBListType | DuckDBArrayType).valueType;
  }
  return item !== type && item.typeId === DuckDBTypeId.DECIMAL;
}

function findDecimalColumns(
  result: ResultTypeMetadataLike,
  lists = false
): number[] {
  const count = result.columnCount;
  if (typeof count !== 'number' || typeof result.columnTypeId !== 'function') {
    return [];
  }
  const columns: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const typeId = result.columnTypeId(index);
    if (
      typeId === DuckDBTypeId.DECIMAL ||
      (lists &&
        (typeId === DuckDBTypeId.LIST || typeId === DuckDBTypeId.ARRAY) &&
        result.columnType &&
        isDecimalList(result.columnType(index)))
    ) {
      columns.push(index);
    }
  }
  return columns;
}

function indexedChunks(result: DuckDBMaterializedResult): ResultChunks {
  const count = result.chunkCount;
  if (count === 1) return singleChunk(result.getChunk(0));
  const first = count ? result.getChunk(0) : undefined;
  return {
    rowCount: result.rowCount,
    first,
    chunkCount: count,
    getChunk: (i) => (i === 0 ? first! : result.getChunk(i)),
  };
}

/**
 * A streaming cursor can only be consumed once. Keep its fetched chunks for
 * conversion retries. A materialized result supports repeatable indexed reads.
 */
async function readResultChunks<T>(
  result: ResultTypeMetadataLike &
    Required<Pick<ResultChunksLike, 'fetchAllChunks'>>,
  convert: (
    chunks: ResultChunks,
    converter: DuckDBValueConverter<JS>,
    exact: boolean
  ) => T,
  exactDecimals: ExecuteClientOptions['exactDecimals'] = false,
  recursiveDecimals = false
): Promise<T> {
  try {
    let chunks: ResultChunks;
    if (result instanceof DuckDBMaterializedResult && !result.isStreaming) {
      chunks = indexedChunks(result);
    } else {
      const fetched = await result.fetchAllChunks();
      chunks = {
        rowCount: fetched.reduce((sum, chunk) => sum + chunk.rowCount, 0),
        first: fetched[0],
        chunkCount: fetched.length,
        getChunk: (i) => fetched[i]!,
      };
    }
    const js = jsConverterFor(chunks.first);
    const exact = !!exactDecimals || recursiveDecimals;
    const lists = exactDecimals === 'lists';
    const finish = (converter: DuckDBValueConverter<JS>) =>
      convert(
        chunks,
        exact
          ? withExactDecimals(converter, recursiveDecimals, js, lists)
          : converter,
        exact
      );
    if (prefersJsonMaterialization(result)) {
      try {
        return finish(PerColumnValueConverter);
      } catch {
        // Keep the native JS fallback for older clients.
      }
    }
    return finish(js);
  } catch (error) {
    throw wrapUnsupportedNodeApiTypeError(result, error);
  }
}

function hasFetchAllChunks<T extends ResultChunksLike>(
  result: T
): result is T & Required<Pick<ResultChunksLike, 'fetchAllChunks'>> {
  return typeof result.fetchAllChunks === 'function';
}

async function materializeResultRows(
  result: {
    getRowsJS: () => Promise<unknown[][] | undefined>;
  } & ResultTypeMetadataLike &
    ResultJsonRowsLike &
    ResultChunksLike,
  exactDecimals: ExecuteClientOptions['exactDecimals'] = false,
  recursiveDecimals = false
): Promise<MaterializedRows> {
  if (hasFetchAllChunks(result)) {
    const exactDecimalColumns =
      exactDecimals || recursiveDecimals
        ? findDecimalColumns(result, exactDecimals === 'lists')
        : [];
    const rows = await readResultChunks(
      result,
      readChunkRows,
      exactDecimalColumns.length > 0 && exactDecimals,
      recursiveDecimals
    );
    return exactDecimalColumns.length > 0
      ? { columns: resolveResultColumns(result), rows, exactDecimalColumns }
      : { columns: resolveResultColumns(result), rows };
  }

  const getRowsJson =
    typeof result.getRowsJson === 'function'
      ? result.getRowsJson.bind(result)
      : undefined;
  const rows = await readPreferredResult({
    readDefault: async () => (await result.getRowsJS()) ?? [],
    readPreferred:
      prefersJsonMaterialization(result) && getRowsJson
        ? async () => (await getRowsJson()) ?? []
        : undefined,
    wrapError: (error) => wrapUnsupportedNodeApiTypeError(result, error),
  });
  const columns = resolveResultColumns(result);

  return { columns, rows };
}

type StreamResultLike = ResultTypeMetadataLike &
  ResultChunksLike & {
    yieldRowsJs: () => AsyncIterable<unknown[][]>;
    yieldRowsJson?: () => AsyncIterable<unknown[][]>;
    close?: () => Promise<void> | void;
    cancel?: () => Promise<void> | void;
    closeSync?: () => void;
  };

type Batch<Row> = {
  columns: string[];
  rows: Row[];
  exactDecimalColumns?: number[];
};
type BatchReader<Row> = {
  read: (
    chunks: ResultChunks,
    columns: string[],
    converter: DuckDBValueConverter<JS>,
    exact: boolean
  ) => Row[];
  fromArrays: (columns: string[], rows: unknown[][]) => Row[];
};

const rawBatchReader: BatchReader<unknown[]> = {
  read: (chunks, _columns, converter, exact) =>
    readChunkRows(chunks, converter, exact),
  fromArrays: (_columns, rows) => rows,
};
const objectBatchReader: BatchReader<RowData> = {
  read: readChunkObjects,
  fromArrays: mapRowsToObjects,
};

async function* yieldChunkRows<Row>(
  fetchChunk: () => Promise<DataChunkLike | null>,
  reader: BatchReader<Row>,
  columns: string[],
  preferJson: boolean,
  exactDecimals = false,
  nestedDecimals = exactDecimals,
  decimalLists = false
): AsyncGenerator<Row[], void, void> {
  let useJson = preferJson;
  let yieldedRows = false;
  const jsonConverter = exactDecimals
    ? withExactDecimals(
        PerColumnValueConverter,
        nestedDecimals,
        undefined,
        decimalLists
      )
    : PerColumnValueConverter;
  let jsConverter: DuckDBValueConverter<JS> | undefined;

  while (true) {
    const chunk = await fetchChunk();
    if (!chunk || chunk.rowCount === 0) {
      return;
    }

    const chunks = singleChunk(chunk);
    let rows: Row[] | undefined;
    if (useJson) {
      try {
        rows = reader.read(chunks, columns, jsonConverter, exactDecimals);
      } catch (error) {
        // Earlier chunks used string values. Switching now would mix formats.
        if (yieldedRows) {
          throw error;
        }
        useJson = false;
      }
    }

    if (rows === undefined) {
      if (!jsConverter) {
        const js = jsConverterFor(chunk);
        jsConverter = exactDecimals
          ? withExactDecimals(js, nestedDecimals, js, decimalLists)
          : js;
      }
      rows = reader.read(chunks, columns, jsConverter, exactDecimals);
    }
    yieldedRows = true;
    yield rows;
  }
}

async function closeStreamResult(result: StreamResultLike): Promise<void> {
  try {
    // node-api 2.0 results close with closeSync(). On DuckDB 2.0 a streaming
    // result that was not read to the end blocks its connection until then.
    if (typeof result.closeSync === 'function') {
      result.closeSync();
      return;
    }
    if (typeof result.close === 'function') {
      await result.close();
      return;
    }
    if (typeof result.cancel === 'function') {
      await result.cancel();
    }
  } catch {
    // Ignore cleanup errors because stream consumers already handled main errors.
  }
}

async function executeMaterialized<T>(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: ExecuteClientOptions,
  fromRows: (result: MaterializedRows) => T,
  fromChunks?: (...args: Parameters<typeof readChunkObjects>) => T
): Promise<T> {
  return withConnection(client, async (connection) => {
    if (isPgDuckClient(connection)) {
      return fromRows(await materializePgDuckRows(connection, query, params));
    }
    return runNodeApiOperation(connection, async () => {
      const { values, types } = toNodeApiParams(params, options.dateParams);
      const result = await connection.run(query, values, types);
      const recursive = options.decimalMode === 'string';
      if (fromChunks && hasFetchAllChunks(result)) {
        const columns = resolveResultColumns(result);
        return readResultChunks<T>(
          result,
          (chunks, converter, exact) =>
            fromChunks(chunks, columns, converter, exact),
          options.exactDecimals,
          recursive
        );
      }
      return fromRows(
        await materializeResultRows(result, options.exactDecimals, recursive)
      );
    });
  });
}

type NormalizedPgDuckResult = {
  rows: unknown[];
  fields?: PgDuckField[];
};

function isPgDuckQueryResult(value: unknown): value is PgDuckQueryResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as PgDuckQueryResult).rows) &&
    'fields' in value &&
    ('command' in value || 'rowCount' in value)
  );
}

function normalizePgDuckResult(
  result: PgDuckQueryResult | unknown[]
): NormalizedPgDuckResult {
  if (!Array.isArray(result)) {
    return { rows: result.rows, fields: result.fields };
  }

  // node-postgres returns one Result per statement for multi-statement SQL.
  // Use the last statement's rows, as node-api does.
  const last = result[result.length - 1];
  if (isPgDuckQueryResult(last)) {
    return { rows: last.rows, fields: last.fields };
  }

  return { rows: result, fields: undefined };
}

function getPgDuckFieldNames(fields: PgDuckField[] | undefined): string[] {
  return fields?.map((field) => field.name) ?? [];
}

function materializedRows(
  columns: string[],
  rows: unknown[][]
): MaterializedRows {
  return { columns: deduplicateColumns(columns), rows };
}

function mapObjectRowsToArrays(
  rows: RowData[],
  columns: string[]
): unknown[][] {
  return rows.map((row) => columns.map((column) => row[column]));
}

function materializePgDuckResultRows(
  result: NormalizedPgDuckResult
): MaterializedRows {
  const { rows } = result;
  const fieldColumns = getPgDuckFieldNames(result.fields);

  if (rows.length === 0) {
    return materializedRows(fieldColumns, []);
  }

  const firstRow = rows[0];
  if (Array.isArray(firstRow)) {
    if (fieldColumns.length === 0 && firstRow.length > 0) {
      throw new Error(
        'pg_duckdb client returned array rows without field metadata. Return `fields` with rowMode "array" results, or return object rows.'
      );
    }
    return materializedRows(fieldColumns, rows as unknown[][]);
  }

  const columns =
    fieldColumns.length > 0 ? fieldColumns : Object.keys(firstRow as RowData);

  return materializedRows(
    columns,
    mapObjectRowsToArrays(rows as RowData[], columns)
  );
}

async function materializePgDuckRows(
  client: PgDuckClient,
  query: string,
  params: unknown[]
): Promise<MaterializedRows> {
  return materializePgDuckResultRows(
    normalizePgDuckResult(
      await client.query({
        text: query,
        values: toPgDuckValues(params),
        rowMode: 'array',
      })
    )
  );
}

function mapRowsToObjects(columns: string[], rows: unknown[][]): RowData[] {
  const rowCount = rows.length;
  const colCount = columns.length;
  const mappedRows: RowData[] = new Array(rowCount);
  const hasProto = columns.includes('__proto__');

  if (!hasProto) {
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const values = rows[rowIndex] as unknown[];
      const row: RowData = {};

      for (let columnIndex = 0; columnIndex < colCount; columnIndex += 1) {
        row[columns[columnIndex]!] = values[columnIndex];
      }

      mappedRows[rowIndex] = row;
    }
    return mappedRows;
  }

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const values = rows[rowIndex] as unknown[];
    const row: RowData = {};

    for (let columnIndex = 0; columnIndex < colCount; columnIndex += 1) {
      assignOwnProperty(
        row,
        columns[columnIndex] as string,
        values[columnIndex]
      );
    }

    mappedRows[rowIndex] = row;
  }

  return mappedRows;
}

function mapRowsToColumnData(
  columns: string[],
  rows: unknown[][]
): Record<string, unknown[]> {
  const columnData: Record<string, unknown[]> = {};
  const valuesByColumn: unknown[][] = [];

  for (const column of columns) {
    const values: unknown[] = [];
    assignOwnProperty(columnData, column, values);
    valuesByColumn.push(values);
  }

  for (const row of rows) {
    for (let index = 0; index < columns.length; index += 1) {
      valuesByColumn[index]?.push(row[index]);
    }
  }

  return columnData;
}

/**
 * Close a connection. A query still running on a node-api connection is
 * interrupted first, because disconnecting under it leaves its promise
 * pending forever. `drainTimeoutMs` bounds the wait for it to settle.
 */
export async function closeClientConnection(
  connection: DuckDBExecutionClient,
  drainTimeoutMs: number = CLOSE_DRAIN_TIMEOUT_MS
): Promise<void> {
  if (isNodeApiConnection(connection)) {
    interruptClientConnection(connection);
    await waitForClientConnectionIdle(connection, drainTimeoutMs);
  }

  await closeDuckDbResource(connection as DisconnectableResource, true);
}

export async function closeDuckDbInstance(
  instance: DuckDBInstance
): Promise<void> {
  await closeDuckDbResource(instance as ClosableResource);
}

async function closeDuckDbResource(
  resource: DisconnectableResource,
  allowDisconnectSync = false
): Promise<void> {
  if (typeof resource.close === 'function') {
    await resource.close();
    return;
  }

  if (typeof resource.closeSync === 'function') {
    resource.closeSync();
    return;
  }

  if (typeof resource.end === 'function') {
    await resource.end();
    return;
  }

  if (allowDisconnectSync && typeof resource.disconnectSync === 'function') {
    resource.disconnectSync();
  }
}

export async function executeOnClient(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: ExecuteClientOptions = {}
): Promise<RowData[]> {
  return executeMaterialized(
    client,
    query,
    params,
    options,
    ({ columns, rows }) => mapRowsToObjects(columns, rows),
    readChunkObjects
  );
}

export async function executeArraysOnClient(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: ExecuteClientOptions = {}
): Promise<ExecuteArraysResult> {
  return executeMaterialized(
    client,
    query,
    params,
    options,
    (result) => result
  );
}

export interface ExecuteInBatchesOptions {
  rowsPerChunk?: number;
  decimalMode?: 'number' | 'string';
  /** How a bare Date parameter binds. See `dateParams` on drizzle(). */
  dateParams?: DateParamType;
}

/** @internal Options of the driver's own streams. */
export interface StreamBatchesOptions extends ExecuteInBatchesOptions {
  /**
   * Read top-level DECIMAL columns as exact strings and list them in each
   * batch's `exactDecimalColumns`, as executeArraysOnClient() does.
   */
  exactDecimals?: ExecuteClientOptions['exactDecimals'];
}

export interface ExecuteBatchesRawChunk {
  columns: string[];
  rows: unknown[][];
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }

  return Math.max(1, Math.floor(value));
}

function resolveRowsPerChunk(
  options: ExecuteInBatchesOptions | undefined
): number {
  return normalizePositiveInteger(options?.rowsPerChunk, 100_000);
}

async function* chunkRowStream<Row>(
  rowStream: AsyncIterable<Row[]> | Iterable<Row[]>,
  columns: string[],
  rowsPerChunk: number,
  ownsRows = false
): AsyncGenerator<Batch<Row>, void, void> {
  let rows: Row[] = [];
  for await (const chunk of rowStream) {
    if (ownsRows && rows.length === 0 && chunk.length === rowsPerChunk) {
      yield { columns, rows: chunk };
      continue;
    }
    for (let i = 0; i < chunk.length; i++) {
      rows.push(chunk[i]!);
      if (rows.length === rowsPerChunk) {
        yield { columns, rows };
        rows = [];
      }
    }
  }
  if (rows.length > 0) yield { columns, rows };
}

/** pg and older clients return arrays. Map one user batch at a time. */
async function* batchArrays<Row>(
  input: AsyncIterable<unknown[][]> | Iterable<unknown[][]>,
  reader: BatchReader<Row>,
  columns: string[],
  rowsPerChunk: number
): AsyncGenerator<Batch<Row>, void, void> {
  for await (const batch of chunkRowStream(input, columns, rowsPerChunk)) {
    yield { columns, rows: reader.fromArrays(columns, batch.rows) };
  }
}

async function* streamBatches<Row>(
  reader: BatchReader<Row>,
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: StreamBatchesOptions = {}
): AsyncGenerator<Batch<Row>, void, void> {
  yield* withConnectionStream(
    client,
    async function* (connection): AsyncGenerator<Batch<Row>> {
      const rowsPerChunk = resolveRowsPerChunk(options);

      if (isPgDuckClient(connection)) {
        const { columns, rows } = await materializePgDuckRows(
          connection,
          query,
          params
        );
        // pg materializes before batching. Native readers supply async
        // batches, but both paths share output boundaries and final flushing.
        yield* batchArrays([rows], reader, columns, rowsPerChunk);
        return;
      }

      // Mark the connection until the stream ends, is broken or throws.
      beginOperation(connection);
      streamingConnections.add(connection);
      let result: StreamResultLike | undefined;

      try {
        const { values, types } = toNodeApiParams(params, options.dateParams);
        result = (await connection.stream(
          query,
          values,
          types
        )) as StreamResultLike;
        yield* streamNodeApiResult(
          reader,
          connection,
          result,
          rowsPerChunk,
          options.decimalMode === 'string',
          options.exactDecimals
        );
      } finally {
        if (result) {
          await closeStreamResult(result);
        }
        streamingConnections.delete(connection);
        endOperation(connection);
      }
    }
  );
}

async function* streamNodeApiResult<Row>(
  reader: BatchReader<Row>,
  connection: DuckDBConnection,
  result: StreamResultLike,
  rowsPerChunk: number,
  recursiveDecimals = false,
  exactDecimals: ExecuteClientOptions['exactDecimals'] = false
): AsyncGenerator<Batch<Row>, void, void> {
  const columns = resolveResultColumns(result);
  const exactDecimalColumns = exactDecimals
    ? findDecimalColumns(result, exactDecimals === 'lists')
    : undefined;
  const resultFetchChunk =
    typeof result.fetchChunk === 'function'
      ? result.fetchChunk.bind(result)
      : undefined;
  // An interrupt from close() ends the stream with an empty chunk, the same
  // as its real end. Report it as an error instead of a short result.
  const fetchChunk = resultFetchChunk
    ? async () => {
        if (closingConnections.has(connection)) {
          throw new Error(CLOSING_CONNECTION_MESSAGE);
        }
        const chunk = await resultFetchChunk();
        if (
          (!chunk || chunk.rowCount === 0) &&
          closingConnections.has(connection)
        ) {
          throw new Error(CLOSING_CONNECTION_MESSAGE);
        }
        return chunk;
      }
    : undefined;
  const prefersJson = prefersJsonMaterialization(result);
  const preferJson = prefersJson && typeof result.yieldRowsJson === 'function';

  try {
    if (fetchChunk) {
      const batches = chunkRowStream(
        yieldChunkRows(
          fetchChunk,
          reader,
          columns,
          prefersJson,
          recursiveDecimals || !!exactDecimals,
          recursiveDecimals,
          exactDecimals === 'lists'
        ),
        columns,
        rowsPerChunk,
        true
      );
      if (!exactDecimalColumns?.length) {
        yield* batches;
        return;
      }
      for await (const batch of batches) {
        yield { ...batch, exactDecimalColumns };
      }
      return;
    }

    if (preferJson) {
      let yieldedJsonRows = false;
      try {
        for await (const chunk of batchArrays(
          result.yieldRowsJson!(),
          reader,
          columns,
          rowsPerChunk
        )) {
          yieldedJsonRows = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (yieldedJsonRows) {
          throw error;
        }
      }
    }

    yield* batchArrays(result.yieldRowsJs(), reader, columns, rowsPerChunk);
  } catch (error) {
    throw wrapUnsupportedNodeApiTypeError(result, error);
  }
}

/**
 * Stream results from DuckDB in batches to avoid fully materializing rows in JS.
 */
export async function* executeInBatches(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: ExecuteInBatchesOptions = {}
): AsyncGenerator<RowData[], void, void> {
  for await (const chunk of streamBatches(
    objectBatchReader,
    client,
    query,
    params,
    options
  )) {
    yield chunk.rows;
  }
}

export async function* executeInBatchesRaw(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: ExecuteInBatchesOptions = {}
): AsyncGenerator<ExecuteBatchesRawChunk, void, void> {
  yield* streamBatches(rawBatchReader, client, query, params, options);
}

/**
 * Return columnar results when the underlying node-api exposes an Arrow/columnar API.
 * Falls back to column-major JS arrays when Arrow is unavailable.
 */
export async function executeArrowOnClient(
  client: DuckDBClientLike,
  query: string,
  params: unknown[],
  options: Pick<ExecuteClientOptions, 'decimalMode' | 'dateParams'> = {}
): Promise<unknown> {
  return await withConnection(client, async (connection) => {
    if (isPgDuckClient(connection)) {
      const { columns, rows } = await materializePgDuckRows(
        connection,
        query,
        params
      );
      return mapRowsToColumnData(columns, rows);
    }

    return await runNodeApiOperation(connection, async () => {
      const { values, types } = toNodeApiParams(params, options.dateParams);
      const result = await connection.run(query, values, types);

      // Runtime detection for Arrow API support (optional method, not in base type)
      const maybeArrow =
        (result as unknown as { toArrow?: () => Promise<unknown> }).toArrow ??
        (result as unknown as { getArrowTable?: () => Promise<unknown> })
          .getArrowTable;

      if (typeof maybeArrow === 'function') {
        return await maybeArrow.call(result);
      }

      // Fallback: return column-major JS arrays to avoid per-row object creation.
      const resultMetadata = result as unknown as ResultTypeMetadataLike &
        ResultChunksLike;
      if (hasFetchAllChunks(resultMetadata)) {
        const columns = resolveResultColumns(resultMetadata);
        return readResultChunks(
          resultMetadata,
          (chunks, converter, exact) => {
            const values = readChunkColumns(
              chunks,
              columns.length,
              converter,
              exact
            );
            const data: Record<string, unknown[]> = {};
            columns.forEach((name, index) =>
              assignOwnProperty(data, name, values[index])
            );
            return data;
          },
          false,
          options.decimalMode === 'string'
        );
      }

      const resultJsonRows = result as ResultJsonRowsLike;
      const getColumnsObjectJson =
        typeof resultJsonRows.getColumnsObjectJson === 'function'
          ? resultJsonRows.getColumnsObjectJson.bind(result)
          : undefined;
      return await readPreferredResult({
        readDefault: () => result.getColumnsObjectJS(),
        readPreferred:
          prefersJsonMaterialization(resultMetadata) && getColumnsObjectJson
            ? () => getColumnsObjectJson()
            : undefined,
        wrapError: (error) =>
          wrapUnsupportedNodeApiTypeError(resultMetadata, error),
      });
    });
  });
}

/** Return this for a cell to append the column's DEFAULT. */
export const APPEND_DEFAULT = Symbol('drizzle-duckdb:append-default');

export interface AppendTarget {
  table: string;
  schema?: string;
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

type AppenderLike = {
  columnCount: number;
  columnType(index: number): DuckDBType;
  endRow(): void;
  appendDefault(): void;
  appendNull(): void;
  appendBoolean(value: boolean): void;
  appendInteger(value: number): void;
  appendBigInt(value: bigint): void;
  appendHugeInt(value: bigint): void;
  appendDouble(value: number): void;
  appendVarchar(value: string): void;
  appendValue(value: DuckDBValue, type?: DuckDBType): void;
  appendDataChunk?(chunk: DuckDBDataChunk): void;
  flushSync(): void;
  closeSync(): void;
  /** Drops rows that are buffered but not flushed. Newer node-api only. */
  clear?(): void;
};

// Only write native vectors for exact matches. setItem() on older node-api
// versions silently truncates out-of-range integers instead of casting them.
function vectorCheck(
  type: DuckDBType
): ((value: unknown) => boolean) | undefined {
  if (type.alias) return undefined;
  switch (type.typeId) {
    case DuckDBTypeId.TINYINT:
      return integerRange(-128, 127);
    case DuckDBTypeId.UTINYINT:
      return integerRange(0, 255);
    case DuckDBTypeId.SMALLINT:
      return integerRange(-32_768, 32_767);
    case DuckDBTypeId.USMALLINT:
      return integerRange(0, 65_535);
    case DuckDBTypeId.UINTEGER:
      return integerRange(0, 4_294_967_295);
    case DuckDBTypeId.INTEGER:
      return (v) => typeof v === 'number' && (v | 0) === v;
    case DuckDBTypeId.DOUBLE:
      return (v) => typeof v === 'number' && !Object.is(v, -0);
    case DuckDBTypeId.BIGINT:
      return (v) => typeof v === 'bigint' && v >= INT64_MIN && v <= INT64_MAX;
    case DuckDBTypeId.UBIGINT:
      return (v) =>
        typeof v === 'bigint' && v >= 0n && v <= 18_446_744_073_709_551_615n;
    case DuckDBTypeId.BOOLEAN:
      return (v) => typeof v === 'boolean';
    case DuckDBTypeId.VARCHAR:
      return (v) => typeof v === 'string';
  }
}

function integerRange(min: number, max: number) {
  return (value: unknown) =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max;
}

/**
 * Batch simple columns in one native append per vector. Read cells in input
 * order exactly once, including defaults and custom column encoders. On the
 * first cast or DEFAULT, finish that chunk in row mode and stay there so
 * buffered rows cannot be overtaken by a later data chunk.
 */
function appendVectorPrefix(
  appender: AppenderLike,
  types: DuckDBType[],
  rowCount: number,
  valueAt: (row: number, column: number) => unknown
): number {
  if (rowCount < 512 || !appender.appendDataChunk) return 0;
  const checks = types.map(vectorCheck);
  if (checks.some((check) => !check)) return 0;
  const size = DuckDBVector.standardSize();
  // setColumns copies into DuckDB-owned vectors. Reuse the JS scratch arrays
  // across full chunks, and trim only the final partial chunk.
  const capacity = Math.min(rowCount, size);
  const columns = types.map(() => new Array<unknown>(capacity));
  for (let start = 0; start < rowCount; start += size) {
    const length = Math.min(rowCount - start, size);
    if (length < capacity) {
      for (const column of columns) column.length = length;
    }
    let compatible = true;
    for (let row = 0; row < length; row++) {
      for (let column = 0; column < types.length; column++) {
        const value = valueAt(start + row, column);
        columns[column]![row] = value;
        if (value !== null && !checks[column]!(value)) compatible = false;
      }
    }
    if (!compatible) {
      for (let row = 0; row < length; row++) {
        for (let column = 0; column < types.length; column++) {
          appendCell(appender, columns[column]![row], types[column]!);
        }
        appender.endRow();
      }
      return start + length;
    }
    const chunk = DuckDBDataChunk.create(types);
    chunk.setColumns(columns as DuckDBValue[][]);
    appender.appendDataChunk(chunk);
  }
  return rowCount;
}

/**
 * Append one cell. DuckDB casts an appended value to the column type, the way
 * it casts a bound parameter, so text reaches DECIMAL, DATE or UUID columns.
 */
function appendCell(
  appender: AppenderLike,
  value: unknown,
  columnType: DuckDBType
): void {
  if (value === APPEND_DEFAULT) {
    appender.appendDefault();
    return;
  }
  if (
    typeof value === 'bigint' &&
    columnType.typeId === DuckDBTypeId.UHUGEINT
  ) {
    // Appenders know the target type, so the upper unsigned half is valid.
    if (BigInt.asUintN(128, value) !== value) {
      throw new RangeError('Bigint is outside the UHUGEINT range.');
    }
    appender.appendValue(value, columnType);
    return;
  }
  const nodeValue = toNodeApiValue(value, columnType);
  if (nodeValue === null) {
    appender.appendNull();
    return;
  }
  switch (typeof nodeValue) {
    case 'string':
      appender.appendVarchar(nodeValue);
      return;
    case 'number':
      if (!Number.isInteger(nodeValue)) {
        appender.appendDouble(nodeValue);
      } else if (nodeValue >= -2_147_483_648 && nodeValue <= 2_147_483_647) {
        appender.appendInteger(nodeValue);
      } else if (Number.isSafeInteger(nodeValue)) {
        appender.appendBigInt(BigInt(nodeValue));
      } else {
        appender.appendDouble(nodeValue);
      }
      return;
    case 'boolean':
      appender.appendBoolean(nodeValue);
      return;
    case 'bigint':
      if (nodeValue >= INT64_MIN && nodeValue <= INT64_MAX) {
        appender.appendBigInt(nodeValue);
      } else {
        appender.appendHugeInt(nodeValue);
      }
      return;
    default: {
      const typed = typedNodeApiParam(nodeValue);
      if (typed) {
        appender.appendValue(typed.value, typed.type);
      } else {
        appender.appendValue(nodeValue);
      }
    }
  }
}

/**
 * The appender only evaluates constant defaults. The common other case is an
 * id column that defaults to nextval().
 */
function explainAppendDefaultError(error: unknown): unknown {
  const column =
    error instanceof Error &&
    /AppendDefault is not supported for column "(.*)"/.exec(error.message)?.[1];
  if (!column) return error;
  return new Error(
    `appendRows(): column "${column}" was left out, and the appender cannot evaluate its default, such as nextval() or a random value. Set "${column}" in every row, or use db.insert().`,
    { cause: error }
  );
}

function quoteAppendIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** TIMESTAMPTZ text the appender reads correctly: it ends in a UTC offset. */
const UTC_TIMESTAMP_TEXT = /(?:Z|[+-]00(?::?00)?| UTC)$/;

/**
 * The appender casts appended text to most column types the way a bound
 * parameter is cast, but not all. It cannot cast text to INTERVAL or INET.
 * Its TIMESTAMPTZ cast ignores an offset other than UTC, and its TIMESTAMPTZ
 * and TIMETZ casts read text without an offset in UTC, not in the session
 * TimeZone. That text is cast by a query before it is appended.
 */
function appenderTextCast(
  type: DuckDBType
): { castType: string; needsCast: (text: string) => boolean } | undefined {
  switch (type.typeId) {
    case DuckDBTypeId.INTERVAL:
      return { castType: 'INTERVAL', needsCast: () => true };
    case DuckDBTypeId.TIMESTAMP_TZ:
      return {
        castType: 'TIMESTAMPTZ',
        needsCast: (text) => !UTC_TIMESTAMP_TEXT.test(text),
      };
    case DuckDBTypeId.TIME_TZ:
      return { castType: 'TIMETZ', needsCast: () => true };
  }
  const alias = (type as { alias?: string }).alias;
  if (alias?.toUpperCase() === 'INET') {
    return { castType: 'INET', needsCast: () => true };
  }
  if (type.typeId === DuckDBTypeId.LIST || type.typeId === DuckDBTypeId.ARRAY) {
    const { valueType, length } = type as DuckDBListType & { length?: number };
    const item = appenderTextCast(valueType);
    return (
      item && {
        castType: `${item.castType}[${length ?? ''}]`,
        needsCast: item.needsCast,
      }
    );
  }
  return undefined;
}

/** Whether a cell holds text that needs its cast, in a list at any depth. */
function hasTextToCast(
  value: unknown,
  needsCast: (text: string) => boolean
): boolean {
  return typeof value === 'string'
    ? needsCast(value)
    : Array.isArray(value) &&
        value.some((item) => hasTextToCast(item, needsCast));
}

/**
 * Read the cells of the columns whose text the appender casts differently
 * from a bound parameter, and cast their distinct strings in one query. A
 * list is cast whole. Each cell is read once, so a column's defaultFn runs
 * once per row, as for the other columns.
 */
async function castAppenderText(
  connection: DuckDBConnection,
  columnTypes: readonly DuckDBType[],
  rowCount: number,
  valueAt: (rowIndex: number, columnIndex: number) => unknown
): Promise<
  Map<number, { values: unknown[]; casts: Map<unknown, DuckDBValue> }>
> {
  const result = new Map<
    number,
    { values: unknown[]; casts: Map<unknown, DuckDBValue> }
  >();
  for (let columnIndex = 0; columnIndex < columnTypes.length; columnIndex++) {
    const cast = appenderTextCast(columnTypes[columnIndex]!);
    if (!cast) continue;
    const values = new Array<unknown>(rowCount);
    const texts = new Set<unknown>();
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const value = valueAt(rowIndex, columnIndex);
      values[rowIndex] = value;
      if (hasTextToCast(value, cast.needsCast)) texts.add(value);
    }
    const casts = new Map<unknown, DuckDBValue>();
    if (texts.size > 0) {
      const list = [...texts];
      const typed = typedNodeApiParam(
        listValue(list.map((value) => toNodeApiValue(value)))
      )!;
      const reader = await connection.runAndReadAll(
        `select cast($1 as ${cast.castType}[]) as v`,
        [typed.value],
        [typed.type]
      );
      const items = (reader.getRows()[0]?.[0] as { items?: DuckDBValue[] })
        ?.items;
      list.forEach((value, index) => casts.set(value, items?.[index] ?? null));
    }
    result.set(columnIndex, { values, casts });
  }
  return result;
}

/**
 * Append rows through node-api's appender, which skips SQL parsing and
 * parameter binding. `bindRows` receives the table's column names in catalog
 * order and returns the value of each cell.
 */
export async function appendRowsOnClient(
  client: DuckDBClientLike,
  target: AppendTarget,
  rowCount: number,
  bindRows: (
    columnNames: string[]
  ) => (rowIndex: number, columnIndex: number) => unknown
): Promise<number> {
  return await withConnection(client, async (connection) => {
    if (
      !isNodeApiConnection(connection) ||
      typeof connection.createAppender !== 'function'
    ) {
      throw new Error(
        'appendRows() needs an @duckdb/node-api connection. Use db.insert() with pg_duckdb clients.'
      );
    }

    return await runNodeApiOperation(connection, async () => {
      const qualified = target.schema
        ? `${quoteAppendIdentifier(target.schema)}.${quoteAppendIdentifier(target.table)}`
        : quoteAppendIdentifier(target.table);
      // The appender exposes column types but not names.
      const probe = await connection.run(`select * from ${qualified} limit 0`);
      const columnNames = probe.columnNames();
      const valueAt = bindRows(columnNames);
      // Cast before the appender opens, so the cast query does not run while
      // rows are buffered.
      const castColumns = await castAppenderText(
        connection,
        columnNames.map((_, index) => probe.columnType(index)),
        rowCount,
        valueAt
      );
      const appender = (await connection.createAppender(
        target.table,
        target.schema ?? null
      )) as unknown as AppenderLike;

      let failed = true;
      try {
        if (appender.columnCount !== columnNames.length) {
          throw new Error(
            `appendRows() cannot append to ${qualified}: the table has ${columnNames.length} columns but its appender takes ${appender.columnCount}, as for tables with generated columns. Use db.insert() instead.`
          );
        }
        const columnTypes = columnNames.map((_, index) =>
          appender.columnType(index)
        );
        const appended = castColumns.size
          ? 0
          : appendVectorPrefix(appender, columnTypes, rowCount, valueAt);
        for (let rowIndex = appended; rowIndex < rowCount; rowIndex += 1) {
          for (
            let columnIndex = 0;
            columnIndex < columnTypes.length;
            columnIndex += 1
          ) {
            const columnType = columnTypes[columnIndex] as DuckDBType;
            const cast = castColumns.get(columnIndex);
            const value = cast
              ? cast.values[rowIndex]
              : valueAt(rowIndex, columnIndex);
            if (cast?.casts.has(value)) {
              appender.appendValue(cast.casts.get(value)!, columnType);
            } else {
              appendCell(appender, value, columnType);
            }
          }
          appender.endRow();
        }
        appender.flushSync();
        failed = false;
        return rowCount;
      } catch (error) {
        throw explainAppendDefaultError(error);
      } finally {
        try {
          // Closing flushes. After a failure, drop the buffered rows first.
          if (failed) appender.clear?.();
          appender.closeSync();
        } catch (error) {
          if (!failed) throw error;
        }
      }
    });
  });
}
