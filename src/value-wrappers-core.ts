/**
 * DuckDB wrapper value helpers that are safe for client-side bundles.
 * These utilities only tag values; conversion to native bindings lives
 * in value-wrappers.ts to avoid pulling @duckdb/node-api into browsers.
 */
import {
  dateToMicros,
  timeFromMicros,
  timestampStringFromMicros,
} from './time.ts';

export const DUCKDB_VALUE_MARKER = Symbol.for('drizzle-duckdb:value');

const APPEND_VALUE = Symbol.for('drizzle-duckdb:append-value');

/**
 * Attach the value the appender takes to a SQL literal that stands for it.
 * Columns that write literals stay usable with appendRows() this way.
 */
export function withAppendValue<T extends object>(
  literal: T,
  value: unknown
): T {
  return Object.assign(literal, { [APPEND_VALUE]: value });
}

/** The value attached to a SQL literal by withAppendValue(), if any. */
export function appendValueOf(literal: object): unknown {
  return (literal as { [APPEND_VALUE]?: unknown })[APPEND_VALUE];
}

export type DuckDBValueKind =
  | 'list'
  | 'array'
  | 'struct'
  | 'map'
  | 'timestamp'
  | 'blob'
  | 'json';

export interface DuckDBValueWrapper<
  TKind extends DuckDBValueKind = DuckDBValueKind,
  TData = unknown,
> {
  readonly [DUCKDB_VALUE_MARKER]: true;
  readonly kind: TKind;
  readonly data: TData;
}

export interface ListValueWrapper extends DuckDBValueWrapper<
  'list',
  unknown[]
> {
  readonly elementType?: string;
}

export interface ArrayValueWrapper extends DuckDBValueWrapper<
  'array',
  unknown[]
> {
  readonly elementType?: string;
  readonly fixedLength?: number;
}

export interface StructValueWrapper extends DuckDBValueWrapper<
  'struct',
  Record<string, unknown>
> {
  readonly schema?: Record<string, string>;
}

export interface MapValueWrapper extends DuckDBValueWrapper<
  'map',
  Record<string, unknown>
> {
  readonly valueType?: string;
}

export interface TimestampValueWrapper extends DuckDBValueWrapper<
  'timestamp',
  Date | string | number | bigint
> {
  readonly withTimezone: boolean;
  readonly precision?: number;
}

export interface BlobValueWrapper extends DuckDBValueWrapper<
  'blob',
  Buffer | Uint8Array
> {}

export interface JsonValueWrapper extends DuckDBValueWrapper<'json', unknown> {}

export type AnyDuckDBValueWrapper =
  | ListValueWrapper
  | ArrayValueWrapper
  | StructValueWrapper
  | MapValueWrapper
  | TimestampValueWrapper
  | BlobValueWrapper
  | JsonValueWrapper;

/**
 * Drizzle renders inlined params, as in `query.inlineParams()`, with their
 * toString(). DuckDB casts a string literal to the type it is used as, so a
 * wrapper prints the text DuckDB reads its value from.
 */
const inlineText = {
  toString(this: AnyDuckDBValueWrapper): string {
    return wrapperText(this);
  },
};

function wrapperText(wrapper: AnyDuckDBValueWrapper): string {
  switch (wrapper.kind) {
    case 'json':
      return JSON.stringify(wrapper.data);
    case 'timestamp':
      return timestampText(wrapper.data, wrapper.withTimezone);
    case 'map':
      return entriesText(
        isTimeType(wrapper.valueType)
          ? Object.fromEntries(
              Object.entries(wrapper.data).map(([key, item]) => [
                key,
                timeItemText(item),
              ])
            )
          : wrapper.data,
        '='
      );
    case 'list':
    case 'array':
      return plainText(
        isTimeType(wrapper.elementType)
          ? timeItemText(wrapper.data)
          : wrapper.data
      );
    default:
      return plainText(wrapper.data);
  }
}

function isTimeType(type: string | undefined): boolean {
  return /^\s*TIME(\s+WITHOUT\s+TIME\s+ZONE)?\s*(\[\d*\]\s*)*$/i.test(
    type ?? ''
  );
}

/** TIME items of a list or map read as bigint microseconds. */
function timeItemText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(timeItemText);
  return typeof value === 'bigint' ? timeFromMicros(value) : value;
}

/** The text DuckDB casts back to the value, for a param sent as a string. */
export function plainText(value: unknown): string {
  if (isDuckDBWrapper(value))
    return wrapperText(value as AnyDuckDBValueWrapper);
  if (value instanceof Date) return timestampText(value, true);
  if (value instanceof Uint8Array) {
    return Array.from(
      value,
      (byte) => `\\x${byte.toString(16).padStart(2, '0')}`
    ).join('');
  }
  if (Array.isArray(value)) return `[${value.map(nestedText).join(', ')}]`;
  if (typeof value === 'object' && value !== null) {
    return entriesText(value as Record<string, unknown>, ': ');
  }
  return Object.is(value, -0) ? '-0' : String(value);
}

/** Text inside a list, struct or map, where DuckDB reads quotes and escapes. */
function nestedText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  const text = plainText(value);
  const isContainer =
    text !== value &&
    !(value instanceof Uint8Array) &&
    !(isDuckDBWrapper(value) && ['json', 'blob'].includes(value.kind));
  return isContainer ? text : quotedText(text);
}

function quotedText(text: string): string {
  return `'${text.replace(/[\\']/g, '\\$&')}'`;
}

function entriesText(data: Record<string, unknown>, separator: string): string {
  const entries = Object.entries(data).map(
    ([key, value]) => quotedText(key) + separator + nestedText(value)
  );
  return `{${entries.join(', ')}}`;
}

function timestampText(
  value: Date | string | number | bigint,
  withTimezone: boolean
): string {
  if (typeof value === 'string') return value;
  const micros =
    typeof value === 'bigint'
      ? value
      : value instanceof Date
        ? dateToMicros(value)
        : BigInt(Math.trunc(value)) * 1000n;
  return timestampStringFromMicros(micros, withTimezone);
}

export function isDuckDBWrapper(
  value: unknown
): value is AnyDuckDBValueWrapper {
  return (
    value !== null &&
    typeof value === 'object' &&
    DUCKDB_VALUE_MARKER in value &&
    (value as DuckDBValueWrapper)[DUCKDB_VALUE_MARKER] === true
  );
}

export function wrapList(
  data: unknown[],
  elementType?: string
): ListValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'list',
    data,
    elementType,
  } as ListValueWrapper;
}

export function wrapArray(
  data: unknown[],
  elementType?: string,
  fixedLength?: number
): ArrayValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'array',
    data,
    elementType,
    fixedLength,
  } as ArrayValueWrapper;
}

export function wrapStruct(
  data: Record<string, unknown>,
  schema?: Record<string, string>
): StructValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'struct',
    data,
    schema,
  } as StructValueWrapper;
}

export function wrapMap(
  data: Record<string, unknown>,
  valueType?: string
): MapValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'map',
    data,
    valueType,
  } as MapValueWrapper;
}

export function wrapTimestamp(
  data: Date | string | number | bigint,
  withTimezone: boolean,
  precision?: number
): TimestampValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'timestamp',
    data,
    withTimezone,
    precision,
  } as TimestampValueWrapper;
}

export function wrapBlob(data: Buffer | Uint8Array): BlobValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'blob',
    data,
  } as BlobValueWrapper;
}

export function wrapJson(data: unknown): JsonValueWrapper {
  return {
    __proto__: inlineText,
    [DUCKDB_VALUE_MARKER]: true,
    kind: 'json',
    data,
  } as JsonValueWrapper;
}
