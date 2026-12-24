import { Column, is, sql, type SQL } from 'drizzle-orm';
import { isSQLWrapper, type SQLWrapper } from 'drizzle-orm/sql/sql';
import { customType } from 'drizzle-orm/pg-core';
import {
  wrapList,
  wrapArray,
  wrapMap,
  wrapBlob,
  wrapJson,
  wrapTimestamp,
  withAppendValue,
  type ListValueWrapper,
  type ArrayValueWrapper,
  type MapValueWrapper,
  type BlobValueWrapper,
  type JsonValueWrapper,
  type TimestampValueWrapper,
} from './value-wrappers-core.ts';
import { coerceArrayString as parseArrayString } from './array-literals.ts';
import { arraySuffix, pgArrayItemType } from './array-types.ts';
import { assignOwnProperty } from './own-property.ts';
import { splitTopLevel } from './sql/split-top-level.ts';
import {
  dateStringFromDate,
  dateSubMillisecondMicros,
  dateToMicros,
  intervalToString,
  timeTzToString,
  parseTimestampString,
  timeFromMicros,
  timeFromNanos,
  timestampStringFromMicros,
  timestampStringToDateInput,
  utcTimestampString,
} from './time.ts';

export { coerceArrayString } from './array-literals.ts';

type IntColType =
  | 'SMALLINT'
  | 'INTEGER'
  | 'BIGINT'
  | 'HUGEINT'
  | 'USMALLINT'
  | 'UINTEGER'
  | 'UBIGINT'
  | 'UHUGEINT'
  | 'INT'
  | 'INT16'
  | 'INT32'
  | 'INT64'
  | 'INT128'
  | 'LONG'
  | 'VARINT';

type FloatColType = 'FLOAT' | 'DOUBLE';

type StringColType = 'STRING' | 'VARCHAR' | 'TEXT';

type BoolColType = 'BOOLEAN' | 'BOOL';

type BlobColType = 'BLOB' | 'BYTEA' | 'VARBINARY';

type DateColType =
  | 'DATE'
  | 'TIME'
  | 'TIME_NS'
  | 'TIMETZ'
  | 'TIMESTAMP'
  | 'DATETIME'
  | 'TIMESTAMPTZ'
  | 'TIMESTAMPTZ_NS'
  | 'TIMESTAMP_MS'
  | 'TIMESTAMP_NS'
  | 'TIMESTAMP_S';

type AnyColType =
  | IntColType
  | FloatColType
  | StringColType
  | BoolColType
  | DateColType
  | BlobColType;

type ListColType = `${AnyColType}[]`;
type ArrayColType = `${AnyColType}[${number}]`;
type StructColType = `STRUCT (${string})`;

type Primitive = AnyColType | ListColType | ArrayColType | StructColType;

/**
 * A DuckDB type name. Known names autocomplete, and any other DuckDB type
 * string (UUID, DECIMAL(10, 2), MAP(VARCHAR, INTEGER), ...) is accepted too.
 */
type DuckDbTypeName<TKnown extends string> = TKnown | (string & {});

interface MapOptions {
  /** Object decoding is opt-in. Default output retains native entry arrays. */
  mode?: 'entries' | 'object';
  /** DuckDB key type for the MAP column. Defaults to STRING. */
  keyType?: DuckDbTypeName<AnyColType>;
}

type ArrayDriverValue =
  unknown[] | string | ListValueWrapper | ArrayValueWrapper;

export type ArrayPredicateValue<T> = T[] | SQLWrapper;

/**
 * Plain objects only. Dates, Buffers and other class instances are values,
 * not structs or maps.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  // A root prototype also matches plain objects from another realm.
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function isNaiveTimestampType(typeHint: string | undefined): boolean {
  return /^(TIMESTAMP(_S|_MS|_NS)?|DATETIME)(\s*\(\s*\d+\s*\))?$/i.test(
    typeHint?.trim() ?? ''
  );
}

/**
 * A Date is an instant. Naive TIMESTAMP targets get its UTC wall time, DATE
 * targets its UTC date, and anything else a TIMESTAMPTZ literal.
 */
function dateLiteral(value: Date, typeHint: string | undefined): string {
  if (Number.isNaN(value.getTime())) {
    throw new Error('Invalid Date parameter: cannot bind an invalid Date');
  }
  if (/^DATE$/i.test(typeHint?.trim() ?? '')) {
    return `DATE '${dateStringFromDate(value)}'`;
  }
  const naive = isNaiveTimestampType(typeHint);
  const year = value.getUTCFullYear();
  // toISOString() drops the microseconds of a Date read from DuckDB.
  if (year <= 0 || year > 9999 || dateSubMillisecondMicros(value)) {
    const literal = timestampStringFromMicros(dateToMicros(value), !naive);
    return naive ? `TIMESTAMP '${literal}'` : `TIMESTAMPTZ '${literal}'`;
  }
  const utc = value.toISOString().replace('T', ' ').replace('Z', '');
  if (naive) {
    return `TIMESTAMP '${utc}'`;
  }
  return `TIMESTAMPTZ '${utc}+00'`;
}

function blobLiteral(value: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (typeof NodeBuffer === 'function') {
    const hex = NodeBuffer.from(
      value.buffer,
      value.byteOffset,
      value.byteLength
    ).toString('hex');
    return `from_hex('${hex}')`;
  }
  let hex = '';
  for (const byte of value) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `from_hex('${hex}')`;
}

function isStructType(typeHint: string | undefined): typeHint is StructColType {
  return /^STRUCT\s*\(/i.test(typeHint?.trim() ?? '');
}

function parseStructSchema(
  typeHint: string | undefined
): Record<string, Primitive> | undefined {
  if (!isStructType(typeHint)) {
    return undefined;
  }

  const inner = typeHint
    .trim()
    .replace(/^STRUCT\s*\(/i, '')
    .replace(/\)$/, '');
  const fields: Record<string, Primitive> = {};

  for (const part of splitTopLevel(inner, ',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match =
      /^"((?:[^"]|"")+)"\s+(.*)$/s.exec(trimmed) ??
      /^([^\s"]+)\s+(.*)$/s.exec(trimmed);
    if (!match) continue;

    const [, key, type] = match;
    assignOwnProperty(
      fields,
      key.replace(/""/g, '"'),
      type.trim() as Primitive
    );
  }

  return fields;
}

function parseUnionMembers(
  typeHint: string | undefined
): Record<string, Primitive> | undefined {
  const match = /^UNION\s*(\(.*\))$/is.exec(typeHint?.trim() ?? '');
  // Member lists have the same grammar as STRUCT fields.
  return match ? parseStructSchema(`STRUCT${match[1]}`) : undefined;
}

function isUnionValue(value: unknown): value is DuckDbUnionValue {
  return isRecord(value) && typeof value.tag === 'string' && 'value' in value;
}

function buildUnionLiteral(
  { tag, value }: DuckDbUnionValue,
  members: Record<string, string>
): SQL | undefined {
  if (!Object.hasOwn(members, tag)) return undefined;
  const type = members[tag]!;
  const name = sql.raw(`"${tag.replace(/"/g, '""')}"`);
  return sql`union_value(${name} := CAST(${valueToSqlLiteral(value, type)} AS ${sql.raw(type)}))`;
}

function parseMapType(
  typeHint: string | undefined
): { keyType: string; valueType: string } | undefined {
  const match = /^MAP\s*\((.*)\)$/is.exec(typeHint?.trim() ?? '');
  if (!match) return undefined;
  const parts = splitTopLevel(match[1]!, ',');
  if (parts.length !== 2) return undefined;
  return { keyType: parts[0]!.trim(), valueType: parts[1]!.trim() };
}

function arrayElementType(typeHint: string | undefined): string | undefined {
  if (!typeHint) return undefined;
  const trimmed = typeHint.trim();
  if (trimmed.endsWith('[]')) {
    return trimmed.slice(0, -2);
  }

  const fixedArrayMatch = /^(.*)\[\d+\]$/s.exec(trimmed);
  return fixedArrayMatch?.[1]?.trim();
}

function coerceArrayDriverValue<TData>(value: ArrayDriverValue): TData[] {
  if (Array.isArray(value)) {
    return value as TData[];
  }

  if (typeof value === 'string') {
    const parsed = parseArrayString(value);
    if (parsed !== undefined) {
      return parsed as TData[];
    }
  }

  return value as unknown as TData[];
}

export function formatLiteral(value: unknown, typeHint?: string): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }

  if (value instanceof Date) {
    return dateLiteral(value, typeHint);
  }

  if (value instanceof Uint8Array) {
    return blobLiteral(value);
  }

  if (typeof value === 'number') {
    // NaN, Infinity and -0 are not SQL number tokens.
    return Number.isFinite(value) && !Object.is(value, -0)
      ? value.toString()
      : `'${Object.is(value, -0) ? '-0' : value}'::DOUBLE`;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (Array.isArray(value)) {
    const elementType = arrayElementType(typeHint);
    return `[${value.map((item) => formatLiteral(item, elementType)).join(', ')}]`;
  }

  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE';
  }

  const str =
    typeof value === 'string'
      ? value
      : (JSON.stringify(value) ?? String(value));

  return stringLiteral(str);
}

/**
 * A SQL string literal. DuckDB's parser stops reading the statement at a NUL
 * character, so a string that holds one is spelled with chr(0).
 */
export function stringLiteral(value: string): string {
  const quote = (part: string) => `'${part.replace(/'/g, "''")}'`;
  if (!value.includes('\0')) {
    return quote(value);
  }
  return `(${value.split('\0').map(quote).join(' || chr(0) || ')})`;
}

export function buildListLiteral(values: unknown[], elementType?: string): SQL {
  if (values.length === 0) {
    // An untyped [] cannot be inferred inside maps or parameters.
    return elementType ? sql.raw(`[]::${elementType}[]`) : sql`[]`;
  }
  const chunks = values.map((v) => valueToSqlLiteral(v, elementType));
  const list = sql`list_value(${sql.join(chunks, sql.raw(', '))})`;
  // String items would otherwise stay VARCHAR, which list functions and
  // nested empty lists of the declared type cannot unify with.
  return elementType ? sql`${list}::${sql.raw(elementType)}[]` : list;
}

export function normalizeArrayPredicateValue<T>(
  values: ArrayPredicateValue<T>,
  elementType?: string
): SQL | SQLWrapper {
  return Array.isArray(values) ? buildListLiteral(values, elementType) : values;
}

/** The element type of a list or array column, used to type literal values. */
function columnElementType(
  column: SQLWrapper,
  values: unknown
): string | undefined {
  if (!is(column, Column)) return undefined;
  // pg-core reports the item type of `.array()` columns without its brackets.
  const suffix = arraySuffix(column);
  if (!suffix) return arrayElementType(column.getSQLType());
  const itemType = /^numeric$/i.test(column.getSQLType())
    ? decimalTypeOf(values)
    : pgArrayItemType(column);
  return itemType && itemType + suffix.slice(2);
}

/** A DECIMAL type that holds every fractional digit of these values. */
function decimalTypeOf(values: unknown): string {
  const scale = (value: unknown): number =>
    Array.isArray(value)
      ? Math.max(0, ...value.map(scale))
      : (/\.(\d+)$/.exec(String(value))?.[1]?.length ?? 0);
  return `DECIMAL(38, ${Math.min(scale(values), 38)})`;
}

/**
 * Lists, structs and maps read TIME as bigint microseconds, TIME_NS as bigint
 * nanoseconds, BIT as bytes, and TIMETZ and INTERVAL as objects. Returns the text DuckDB casts back to those types.
 */
function nestedTimeString(
  value: unknown,
  typeHint: string | undefined
): string | undefined {
  if (!typeHint || value === null) return undefined;
  if (typeof value === 'bigint') {
    if (/^\s*TIME_NS\s*$/i.test(typeHint)) return timeFromNanos(value);
    return /^\s*TIME(\s+WITHOUT\s+TIME\s+ZONE)?\s*$/i.test(typeHint)
      ? timeFromMicros(value)
      : undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (value instanceof Uint8Array) {
    return isBitType(typeHint) ? bitString(value) : undefined;
  }
  if (/^\s*INTERVAL\s*$/i.test(typeHint) && isIntervalParts(value)) {
    return intervalToString(
      Number(value.months),
      Number(value.days),
      BigInt(value.micros)
    );
  }
  if (
    /^\s*(TIMETZ|TIME\s+WITH\s+TIME\s+ZONE)\s*$/i.test(typeHint) &&
    'micros' in value &&
    'offset' in value
  ) {
    return timeTzToString(BigInt(value.micros as bigint), Number(value.offset));
  }
  return undefined;
}

function isBitType(typeHint: string): boolean {
  return /^\s*BIT(STRING)?\s*$/i.test(typeHint);
}

/**
 * The bits of a BIT that a list, struct or map reads as bytes: the number of
 * padding bits, then the bits after that many ones. Undefined for other bytes.
 */
function bitString(bytes: Uint8Array): string | undefined {
  const padding = bytes[0];
  if (padding === undefined || padding > 7 || bytes.length < 2) {
    return undefined;
  }
  const bits = Array.from(bytes.subarray(1), (byte) =>
    byte.toString(2).padStart(8, '0')
  ).join('');
  return bits.startsWith('1'.repeat(padding)) ? bits.slice(padding) : undefined;
}

function isJsonType(typeHint: string | undefined): boolean {
  return /^\s*JSON\s*$/i.test(typeHint ?? '');
}

/**
 * JSON items of a list, struct or map as JSON text, the form they read back
 * in. As SQL lists and structs, items would be merged into one shared type.
 * Strings are JSON text already, as in duckDbJson().
 */
function encodeNestedJson(value: unknown, typeHint: string | undefined) {
  if (value === null || value === undefined || isSQLWrapper(value)) {
    return value;
  }
  if (isJsonType(typeHint)) {
    if (typeof value === 'string') return value;
    return typeof value === 'bigint'
      ? value.toString()
      : (JSON.stringify(value) ?? null);
  }
  const elementType = arrayElementType(typeHint);
  return elementType && Array.isArray(value)
    ? encodeJsonItems(value, elementType)
    : value;
}

function encodeJsonItems(values: unknown[], elementType: string): unknown[] {
  return /\bJSON\b/i.test(elementType)
    ? values.map((value) => encodeNestedJson(value, elementType))
    : values;
}

/**
 * node-api binds a list with one item type. Items that do not share one, such
 * as a Date next to 'infinity', are sent as text for DuckDB to cast.
 */
function leafEncoder(
  leaves: unknown[],
  leafType: string
): ((value: unknown) => unknown) | undefined {
  if (/^TIME_NS$/i.test(leafType)) {
    return leaves.some((leaf) => typeof leaf === 'bigint')
      ? (value) => (typeof value === 'bigint' ? timeFromNanos(value) : value)
      : undefined;
  }
  if (/^(?:UHUGEINT|BIGNUM|VARINT)$/i.test(leafType)) {
    // A JS bigint binds as HUGEINT, which holds 127 bits.
    return leaves.some(
      (leaf) => typeof leaf === 'bigint' && BigInt.asIntN(128, leaf) !== leaf
    )
      ? (value) => (typeof value === 'bigint' ? value.toString() : value)
      : undefined;
  }
  if (isBitType(leafType)) {
    return leaves.some((leaf) => leaf instanceof Uint8Array)
      ? (value) =>
          value instanceof Uint8Array ? (bitString(value) ?? value) : value
      : undefined;
  }
  if (!/^(?:DATE|TIMESTAMP|DATETIME)/i.test(leafType)) return undefined;
  const mixed =
    leaves.some((leaf) => leaf instanceof Date) &&
    leaves.some((leaf) => typeof leaf === 'string');
  if (!mixed) return undefined;
  const day = /^DATE$/i.test(leafType);
  return (value) => {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) return value;
    return day
      ? dateStringFromDate(value)
      : timestampStringFromMicros(dateToMicros(value), true);
  };
}

/** Items of a list or map as values that bind with the declared item type. */
function encodeItems(values: unknown[], itemType: string): unknown[] {
  const leafType = itemType.replace(/(?:\s*\[\d*\])+\s*$/, '').trim();
  const items = encodeJsonItems(values, itemType);
  const encode = leafEncoder(items.flat(Infinity), leafType);
  if (!encode) return items;
  const map = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(map) : encode(value);
  return items.map(map);
}

function encodeMapValues(
  record: Record<string, unknown>,
  valueType: string
): Record<string, unknown> {
  const values = Object.values(record);
  const items = encodeItems(values, valueType);
  if (items === values) return record;
  const encoded: Record<string, unknown> = {};
  Object.keys(record).forEach((key, index) =>
    assignOwnProperty(encoded, key, items[index])
  );
  return encoded;
}

/**
 * Items encoded as text go out as a typed SQL literal: DuckDB reads text cast
 * to JSON[] as one document, and compares an untyped text list as text. The
 * appender casts the wrapped value itself.
 */
function withTypedLiteral<T extends object>(
  wrapped: T,
  isEncoded: boolean,
  literal: () => SQL
): T | SQL {
  return isEncoded ? withAppendValue(literal(), wrapped) : wrapped;
}

function valueToSqlLiteral(input: unknown, typeHint?: string): SQL {
  const value = encodeNestedJson(input, typeHint);
  if (isSQLWrapper(value)) {
    return sql`${value}`;
  }

  const time = nestedTimeString(value, typeHint);
  if (time !== undefined) {
    return sql.raw(stringLiteral(time));
  }

  // A struct_pack per map would merge every key into one STRUCT type.
  const mapType = parseMapType(typeHint);
  if (mapType && value !== null && typeof value === 'object') {
    return buildMapLiteral(
      mapRecord(value as Record<string, unknown>),
      mapType.valueType,
      mapType.keyType
    );
  }

  if (Array.isArray(value)) {
    return buildListLiteral(value, arrayElementType(typeHint));
  }

  const members = parseUnionMembers(typeHint);
  if (members && isUnionValue(value)) {
    const literal = buildUnionLiteral(value, members);
    // List items need one type, whichever members they hold.
    if (literal) return sql`${literal}::${sql.raw(typeHint!)}`;
  }

  if (isRecord(value)) {
    return buildStructLiteral(value, parseStructSchema(typeHint));
  }

  return sql.raw(formatLiteral(value, typeHint));
}

export function buildStructLiteral(
  value: Record<string, unknown>,
  schema?: Record<string, DuckDbTypeName<Primitive>>
): SQL {
  let entries = Object.entries(value);
  if (entries.length === 0 && schema) {
    // DuckDB fills missing fields with NULL but cannot cast a struct that has
    // no field at all, so {} names the first one.
    entries = Object.keys(schema)
      .slice(0, 1)
      .map((key) => [key, null]);
  }
  const parts = entries.map(([key, val]) => {
    const typeHint =
      schema && Object.hasOwn(schema, key) ? schema[key] : undefined;
    // Quote locally so keys are escaped whatever the dialect's escapeName does.
    const name = sql.raw(`"${key.replace(/"/g, '""')}"`);
    return sql`${name} := ${valueToSqlLiteral(val, typeHint)}`;
  });
  return sql`struct_pack(${sql.join(parts, sql.raw(', '))})`;
}

export function buildMapLiteral(
  value: Record<string, unknown>,
  valueType?: string,
  keyType = 'TEXT'
): SQL {
  const keys = Object.keys(value);
  const vals = Object.values(value);
  const keyList = buildListLiteral(keys, keyType);
  const valList = buildListLiteral(vals, valueType);
  return sql`map(${keyList}, ${valList})`;
}

/**
 * Node API list and map parameters infer their element type from the items,
 * so structs and blobs in them cannot be bound. Those values are sent as SQL
 * literals typed from the declared column type instead.
 */
function needsLiteral(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(needsLiteral);
  }
  return isRecord(value) || value instanceof Map || value instanceof Uint8Array;
}

export const duckDbList = <TData = unknown>(
  name: string,
  elementType: DuckDbTypeName<AnyColType>
) =>
  customType<{
    data: TData[];
    driverData: ListValueWrapper | unknown[] | string;
  }>({
    dataType() {
      return `${elementType}[]`;
    },
    toDriver(input: TData[]): ListValueWrapper | SQL {
      const value = encodeItems(input, elementType);
      if (needsLiteral(value)) {
        return buildListLiteral(value, elementType);
      }
      return withTypedLiteral(
        wrapList(value, elementType),
        value !== input,
        () => buildListLiteral(value, elementType)
      );
    },
    fromDriver(value: unknown[] | string | ListValueWrapper): TData[] {
      return coerceArrayDriverValue(value);
    },
  })(name);

export const duckDbArray = <TData = unknown>(
  name: string,
  elementType: DuckDbTypeName<AnyColType>,
  fixedLength?: number
) =>
  customType<{
    data: TData[];
    driverData: ArrayValueWrapper | unknown[] | string;
  }>({
    dataType() {
      return fixedLength
        ? `${elementType}[${fixedLength}]`
        : `${elementType}[]`;
    },
    toDriver(input: TData[]): ArrayValueWrapper | SQL {
      const value = encodeItems(input, elementType);
      if (needsLiteral(value)) {
        return buildListLiteral(value, elementType);
      }
      return withTypedLiteral(
        wrapArray(value, elementType, fixedLength),
        value !== input,
        () => buildListLiteral(value, elementType)
      );
    },
    fromDriver(value: unknown[] | string | ArrayValueWrapper): TData[] {
      return coerceArrayDriverValue(value);
    },
  })(name);

export const duckDbMap = <TData extends Record<string, any>>(
  name: string,
  valueType: DuckDbTypeName<AnyColType | ListColType | ArrayColType>,
  options: MapOptions = {}
) =>
  customType<{ data: TData; driverData: MapValueWrapper | TData }>({
    dataType() {
      return `MAP (${options.keyType ?? 'STRING'}, ${valueType})`;
    },
    toDriver(input: TData) {
      const record = mapRecord(input);
      const value = encodeMapValues(record, valueType);
      // An empty map has no items to infer its key and value types from.
      if (
        Object.keys(value).length === 0 ||
        Object.values(value).some(needsLiteral)
      ) {
        return buildMapLiteral(value, valueType, options.keyType);
      }
      return withTypedLiteral(wrapMap(value, valueType), value !== record, () =>
        buildMapLiteral(value, valueType, options.keyType)
      );
    },
    fromDriver(value: TData | MapValueWrapper): TData {
      // node-api's JS converter represents MAP as key/value entries.
      if (options.mode === 'object' && Array.isArray(value)) {
        return Object.fromEntries(
          value.map((entry: { key: unknown; value: unknown }) => [
            mapKeyString(entry.key, options.keyType),
            entry.value,
          ])
        ) as TData;
      }
      return value as TData;
    },
  })(name);

/**
 * A MAP as an object. Also takes the `{ key, value }` entries that a MAP
 * reads as by default, and a JS Map, which has no own properties.
 */
function mapRecord(
  input: Record<string, unknown> | Map<unknown, unknown>
): Record<string, unknown> {
  let entries: Iterable<[key: unknown, value: unknown]>;
  if (input instanceof Map) {
    entries = input;
  } else if (Array.isArray(input)) {
    entries = input.map((entry): [unknown, unknown] => {
      if (!isRecord(entry) || !('key' in entry)) {
        throw new Error(
          'duckDbMap() needs an object, a Map or an array of { key, value } entries.'
        );
      }
      return [entry.key, entry.value];
    });
  } else {
    return input;
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    assignOwnProperty(record, mapKeyString(key, undefined), value);
  }
  return record;
}

/**
 * Object keys for a decoded MAP. Dates use DuckDB's text, not the host's
 * local `Date#toString()`, so keys match what was written.
 */
function mapKeyString(key: unknown, keyType: string | undefined): string {
  if (key instanceof Date) {
    if (/^DATE$/i.test(keyType?.trim() ?? '')) {
      return dateStringFromDate(key);
    }
    const withTimezone =
      /^(?:TIMESTAMPTZ|TIMESTAMP_TZ|TIMESTAMP\s+WITH\s+TIME\s+ZONE)$/i.test(
        keyType?.trim() ?? ''
      );
    return timestampStringFromMicros(dateToMicros(key), withTimezone);
  }
  return String(key);
}

export const duckDbStruct = <TData extends Record<string, any>>(
  name: string,
  schema: Record<string, DuckDbTypeName<Primitive>>
) => {
  const fields = Object.entries(schema).map(
    ([key, type]) => `"${key.replace(/"/g, '""')}" ${type}`
  );
  const structType = `STRUCT (${fields.join(', ')})`;
  return customType<{ data: TData; driverData: TData }>({
    dataType: () => structType,
    toDriver(value: TData) {
      // Use SQL literals for structs due to DuckDB type inference issues
      // with nested empty lists
      // A comparison would otherwise cast the column to the literal's type,
      // and match TIME or DECIMAL fields by their text.
      return sql`${buildStructLiteral(value, schema)}::${sql.raw(structType)}`;
    },
    fromDriver(value: TData | string): TData {
      if (typeof value === 'string') {
        try {
          return JSON.parse(value) as TData;
        } catch {
          return value as unknown as TData;
        }
      }
      return value;
    },
  })(name);
};

/** A UNION value as DuckDB returns it: the member name and its value. */
export interface DuckDbUnionValue<TTag extends string = string> {
  tag: TTag;
  value: unknown;
}

/**
 * UNION column. Values are `{ tag, value }` objects, the shape DuckDB reads
 * back, and are written with `union_value(tag := value)` cast to the member
 * type.
 */
export const duckDbUnion = <TData extends DuckDbUnionValue = DuckDbUnionValue>(
  name: string,
  members: Record<string, DuckDbTypeName<Primitive>>
) =>
  customType<{ data: TData; driverData: TData }>({
    dataType() {
      const fields = Object.entries(members).map(
        ([tag, type]) => `"${tag.replace(/"/g, '""')}" ${type}`
      );
      return `UNION (${fields.join(', ')})`;
    },
    toDriver(value: TData): SQL {
      const literal = buildUnionLiteral(value, members);
      if (literal === undefined) {
        throw new Error(
          `UNION column "${name}" has no member "${String(value.tag)}". Members: ${Object.keys(members).join(', ')}`
        );
      }
      return literal;
    },
    fromDriver(value: TData): TData {
      return value;
    },
  })(name);

// Cast each member before DuckDB chooses a common list type. Otherwise
// [1, 'two'] either coerces both members or fails during binding.
function variantExpression(value: unknown): SQL {
  if (Array.isArray(value)) {
    const items = Array.from(value, variantExpression);
    return sql`[${sql.join(items, sql`, `)}]::VARIANT`;
  }
  if (isRecord(value)) {
    const fields = Object.entries(value).map(([key, item]) => {
      if (!key || key.includes('\0')) {
        throw new Error(
          'VARIANT object keys must be nonempty and contain no NUL bytes'
        );
      }
      // node-api decodes VARIANT objects through normal JS assignment and
      // silently loses this key. Reject the write before it can lose data.
      if (key === '__proto__') {
        throw new Error(
          'VARIANT cannot round-trip "__proto__". Use duckDbJson() for this object.'
        );
      }
      const field = sql.raw(`"${key.replace(/"/g, '""')}"`);
      return sql`${field} := ${variantExpression(item)}`;
    });
    // DuckDB cannot construct an empty STRUCT.
    if (!fields.length) return sql`'{}'::JSON::VARIANT`;
    return sql`struct_pack(${sql.join(fields, sql`, `)})::VARIANT`;
  }
  if (typeof value === 'string') {
    // A JSON string stays a string, even when it looks like a pg array literal.
    return sql`${sql.param(wrapJson(value))}::JSON::VARIANT`;
  }
  if (typeof value === 'number') {
    // Larger integral JS numbers normally bind as BIGINT and read back as bigint.
    return sql`${sql.param(value)}::DOUBLE::VARIANT`;
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value instanceof Date ||
    value instanceof Uint8Array
  ) {
    return sql`${sql.param(value)}::VARIANT`;
  }
  throw new TypeError(
    'Unsupported VARIANT value. Use a scalar, array, plain object or null.'
  );
}

/** Native DuckDB VARIANT. Reads retain the node-api value, including bigint. */
export const duckDbVariant = <TData = unknown>(name: string) =>
  customType<{ data: TData; driverData: TData }>({
    dataType: () => 'VARIANT',
    toDriver: variantExpression,
    fromDriver: (value) => value,
  })(name);

/**
 * JSON column type that wraps values and delays JSON.stringify() to binding time.
 * This ensures consistent handling with other wrapped types.
 *
 * Note: DuckDB stores JSON as VARCHAR internally, so the final binding
 * is always a stringified JSON value.
 */
export const duckDbJson = <TData = unknown>(name: string) =>
  customType<{ data: TData; driverData: JsonValueWrapper | SQL | string }>({
    dataType() {
      return 'JSON';
    },
    toDriver(value: TData): JsonValueWrapper | SQL | string {
      // Pass through strings directly
      if (typeof value === 'string') {
        return value;
      }
      // Pass through SQL expressions. A JSON document can never carry a
      // getSQL function, so a document with a `queryChunks` key stays data.
      if (isSQLWrapper(value)) {
        return sql`${value}`;
      }
      // Wrap non-string values for delayed stringify at binding time
      return wrapJson(value);
    },
    fromDriver(value: SQL | string | JsonValueWrapper) {
      if (typeof value !== 'string') {
        return value as unknown as TData;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        return value as unknown as TData;
      }
      try {
        return JSON.parse(trimmed) as TData;
      } catch {
        return value as unknown as TData;
      }
    },
  })(name);

export const duckDbBlob = customType<{
  data: Buffer;
  driverData: BlobValueWrapper | Uint8Array | string;
  default: false;
}>({
  dataType() {
    return 'BLOB';
  },
  toDriver(value: Buffer): BlobValueWrapper {
    return wrapBlob(value);
  },
  fromDriver(value: BlobValueWrapper | Uint8Array | string): Buffer {
    // Some result paths render BLOB as DuckDB text such as '\x01\x02'.
    if (typeof value === 'string') {
      return toBuffer(bytesFromBlobString(value));
    }
    return toBuffer(value instanceof Uint8Array ? value : value.data);
  },
});

/**
 * Decode DuckDB's BLOB text form. Printable ASCII bytes appear as themselves
 * and every other byte, including the backslash, as `\xNN`.
 */
function bytesFromBlobString(value: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const hex = value.slice(i + 2, i + 4);
    if (
      value[i] === '\\' &&
      (value[i + 1] === 'x' || value[i + 1] === 'X') &&
      /^[0-9a-f]{2}$/i.test(hex)
    ) {
      bytes.push(parseInt(hex, 16));
      i += 3;
    } else {
      bytes.push(value.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

function toBuffer(bytes: Uint8Array): Buffer {
  // Buffer is missing in browsers, where this module may be loaded.
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (!NodeBuffer || NodeBuffer.isBuffer(bytes)) {
    return bytes as Buffer;
  }
  return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export const duckDbInet = (name: string) =>
  customType<{ data: string; driverData: string }>({
    dataType() {
      return 'INET';
    },
    toDriver(value: string) {
      return value;
    },
  })(name);

interface IntervalParts {
  months: number | string;
  days: number | string;
  micros: bigint | number | string;
}

function isIntervalParts(value: unknown): value is IntervalParts {
  return (
    value !== null &&
    typeof value === 'object' &&
    'months' in value &&
    'days' in value &&
    'micros' in value
  );
}

export const duckDbInterval = (name: string) =>
  customType<{ data: string; driverData: string | IntervalParts }>({
    dataType() {
      return 'INTERVAL';
    },
    toDriver(value: string) {
      return value;
    },
    fromDriver(value: string | IntervalParts): string {
      // DuckDB returns { months, days, micros }. Format it as DuckDB text,
      // which matches the string type and can be written back.
      if (isIntervalParts(value)) {
        return intervalToString(
          Number(value.months),
          Number(value.days),
          BigInt(value.micros)
        );
      }
      return String(value);
    },
  })(name);

type TimestampMode = 'date' | 'string';

type DuckDbTimestampType =
  | 'TIMESTAMP'
  | 'TIMESTAMPTZ'
  | 'TIMESTAMP_S'
  | 'TIMESTAMP_MS'
  | 'TIMESTAMP_NS'
  | 'TIMESTAMPTZ_NS';

type DuckDbTimeType = 'TIME' | 'TIMETZ' | 'TIME_NS';

interface TimestampOptions {
  withTimezone?: boolean;
  mode?: TimestampMode;
  precision?: number;
  bindMode?: 'auto' | 'bind' | 'literal';
  duckDbType?: DuckDbTimestampType;
}

interface TimeOptions {
  withTimezone?: boolean;
  duckDbType?: DuckDbTimeType;
}

function resolveTimestampType(options: TimestampOptions): DuckDbTimestampType {
  if (options.duckDbType) {
    return options.duckDbType;
  }

  return options.withTimezone ? 'TIMESTAMPTZ' : 'TIMESTAMP';
}

function isTimestampWithTimezone(
  duckDbType: DuckDbTimestampType,
  options: TimestampOptions
): boolean {
  return (
    duckDbType === 'TIMESTAMPTZ' ||
    duckDbType === 'TIMESTAMPTZ_NS' ||
    options.withTimezone === true
  );
}

function resolveTimeType(options: TimeOptions): DuckDbTimeType {
  if (options.duckDbType) {
    return options.duckDbType;
  }

  return options.withTimezone ? 'TIMETZ' : 'TIME';
}

/**
 * Render a timestamp for inline SQL. ISO-like strings are rebuilt from their
 * parsed parts, anything else is passed to DuckDB as an escaped string.
 *
 * Strings are read the same way bind mode reads them: a missing offset means
 * UTC. DuckDB would otherwise read a TIMESTAMPTZ literal without an offset in
 * the session TimeZone, and drop the offset from a naive TIMESTAMP literal.
 */
function timestampLiteral(value: Date | string, withTimezone: boolean): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Invalid Date parameter: cannot bind an invalid Date');
    }
    // DuckDB rejects the signed six-digit year in extended ISO strings.
    const time = value.toISOString().split('T')[1]!.replace('Z', '');
    const micros = dateSubMillisecondMicros(value);
    const digits = micros ? String(micros).padStart(3, '0') : '';
    return `${dateStringFromDate(value)} ${time}${digits}+00`;
  }

  const parts = parseTimestampString(value);
  if (!parts) {
    return value.replace(/'/g, "''");
  }

  const fraction = parts.fraction ? `.${parts.fraction}` : '';
  const offset = parts.offset === 'Z' ? '+00' : parts.offset;

  if (withTimezone) {
    const time = ` ${parts.time ?? '00:00:00'}`;
    return `${parts.date}${time}${fraction}${offset ?? '+00'}`;
  }

  if (offset && !/^[+-]00(:00)?$/.test(offset)) {
    const utc = utcTimestampString(parts);
    if (utc) {
      return `${utc}+00`;
    }
  }

  const time = parts.time ? ` ${parts.time}` : '';
  return `${parts.date}${time}${fraction}${offset ?? ''}`;
}

/**
 * Format a TIMESTAMP read for string mode. Naive values keep their wall time
 * without an offset. TIMESTAMPTZ values are rendered in UTC with `+00`.
 * Fractional digits are kept as far as the driver value carries them.
 */
function timestampModeString(value: unknown, withTimezone: boolean): string {
  if (value instanceof Date) {
    return timestampStringFromMicros(dateToMicros(value), withTimezone);
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    'micros' in value &&
    typeof value.micros === 'bigint'
  ) {
    return timestampStringFromMicros(value.micros, withTimezone);
  }

  const text = typeof value === 'string' ? value : String(value);
  const parts = withTimezone ? parseTimestampString(text) : undefined;
  if (!parts) {
    return text;
  }
  const utc = utcTimestampString(parts);
  return utc ? `${utc}+00` : text;
}

function shouldBindTimestamp(options: TimestampOptions): boolean {
  if (
    options.duckDbType &&
    options.duckDbType !== 'TIMESTAMP' &&
    options.duckDbType !== 'TIMESTAMPTZ'
  ) {
    return false;
  }

  const bindMode = options.bindMode ?? 'auto';
  if (bindMode === 'bind') return true;
  if (bindMode === 'literal') return false;

  const isBun =
    typeof process !== 'undefined' &&
    typeof process.versions?.bun !== 'undefined';
  if (isBun) return false;

  const forceLiteral =
    typeof process !== 'undefined'
      ? process.env.DRIZZLE_DUCKDB_FORCE_LITERAL_TIMESTAMPS
      : undefined;

  if (forceLiteral && forceLiteral !== '0') {
    return false;
  }

  return true;
}

export const duckDbTimestamp = <TMode extends TimestampMode = 'date'>(
  name: string,
  options: TimestampOptions & { mode?: TMode } = {}
) =>
  customType<{
    data: Date | string;
    driverData: SQL | string | Date | TimestampValueWrapper;
  }>({
    dataType() {
      const duckDbType = resolveTimestampType(options);
      if (duckDbType !== 'TIMESTAMP') {
        return duckDbType;
      }
      const precision = options.precision ? `(${options.precision})` : '';
      return `TIMESTAMP${precision}`;
    },
    toDriver(
      value: Date | string
    ): SQL | string | Date | TimestampValueWrapper {
      const duckDbType = resolveTimestampType(options);
      const withTimezone = isTimestampWithTimezone(duckDbType, options);

      if (shouldBindTimestamp(options)) {
        return wrapTimestamp(value, withTimezone, options.precision);
      }

      const text = timestampLiteral(value, withTimezone);
      const isMicros =
        duckDbType === 'TIMESTAMP' || duckDbType === 'TIMESTAMPTZ';
      return withAppendValue(
        sql.raw(`${duckDbType} '${text}'`),
        isMicros ? wrapTimestamp(value, withTimezone, options.precision) : text
      );
    },
    fromDriver(value: Date | string | SQL | TimestampValueWrapper) {
      if (
        value &&
        typeof value === 'object' &&
        'kind' in value &&
        (value as TimestampValueWrapper).kind === 'timestamp'
      ) {
        const wrapped = value as TimestampValueWrapper;
        value =
          wrapped.data instanceof Date
            ? wrapped.data
            : typeof wrapped.data === 'number' ||
                typeof wrapped.data === 'bigint'
              ? new Date(Number(wrapped.data) / 1000)
              : wrapped.data;
      }
      if (options.mode === 'string') {
        return timestampModeString(
          value,
          isTimestampWithTimezone(resolveTimestampType(options), options)
        );
      }
      if (value instanceof Date) {
        return value;
      }
      // A Date cannot hold DuckDB's infinite timestamps, so keep their text.
      if (value === 'infinity' || value === '-infinity') {
        return value;
      }
      const stringValue = typeof value === 'string' ? value : value.toString();
      return new Date(timestampStringToDateInput(stringValue));
    },
  })(name).$type<TMode extends 'string' ? string : Date | string>();

export const duckDbDate = (name: string) =>
  customType<{ data: string | Date; driverData: string | Date }>({
    dataType() {
      return 'DATE';
    },
    toDriver(value: string | Date) {
      if (!(value instanceof Date)) return value;
      if (Number.isNaN(value.getTime())) {
        throw new Error('Invalid Date parameter: cannot bind an invalid Date');
      }
      // A Date binds as a TIMESTAMP, so one with a time would match no day.
      return dateStringFromDate(value);
    },
    fromDriver(value: string | Date) {
      return value instanceof Date ? dateStringFromDate(value) : value;
    },
  })(name);

export const duckDbTime = (name: string, options: TimeOptions = {}) =>
  customType<{ data: string; driverData: string | bigint }>({
    dataType() {
      return resolveTimeType(options);
    },
    toDriver(value: string) {
      return value;
    },
    fromDriver(value: string | bigint) {
      if (typeof value === 'bigint') {
        return timeFromMicros(value);
      }
      return value;
    },
  })(name);

export function duckDbArrayContains<T>(
  column: SQLWrapper,
  values: ArrayPredicateValue<T>
): SQL {
  const rhs = normalizeArrayPredicateValue(
    values,
    columnElementType(column, values)
  );
  return sql`array_has_all(${column}, ${rhs})`;
}

export function duckDbArrayContained<T>(
  column: SQLWrapper,
  values: ArrayPredicateValue<T>
): SQL {
  const rhs = normalizeArrayPredicateValue(
    values,
    columnElementType(column, values)
  );
  return sql`array_has_all(${rhs}, ${column})`;
}

export function duckDbArrayOverlaps<T>(
  column: SQLWrapper,
  values: ArrayPredicateValue<T>
): SQL {
  const rhs = normalizeArrayPredicateValue(
    values,
    columnElementType(column, values)
  );
  return sql`array_has_any(${column}, ${rhs})`;
}
