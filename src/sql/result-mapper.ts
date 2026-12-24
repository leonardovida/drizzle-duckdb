import {
  Column,
  SQL,
  StringChunk,
  Subquery,
  getTableName,
  is,
  sql,
  type AnyColumn,
  type DriverValueDecoder,
  type SelectedFieldsOrdered,
} from 'drizzle-orm';
import {
  PgArray,
  PgCustomColumn,
  PgDate,
  PgDateString,
  PgInet,
  PgInterval,
  PgTime,
  PgTimestamp,
  PgTimestampString,
} from 'drizzle-orm/pg-core';
import { assignOwnProperty } from '../own-property.ts';
import {
  dateStringFromDate,
  dateSubMillisecondMicros,
  intervalToString,
  timeFromMicros,
  timeTzToString,
} from '../time.ts';

type SQLInternal<T = unknown> = SQL<T> & {
  decoder: DriverValueDecoder<T, any>;
};

type SQLCarrier = {
  getSQL?: () => SQL;
  sql?: SQL;
};

type DecoderInput<TDecoder extends DriverValueDecoder<unknown, unknown>> =
  Parameters<TDecoder['mapFromDriverValue']>[0];

type NullifyMap = Record<string, string | false>;
type ResultRow = Record<string, unknown>;

const passthroughDecoder: DriverValueDecoder<unknown, unknown> = {
  mapFromDriverValue: (value) => value,
};

function toDecoderInput<TDecoder extends DriverValueDecoder<unknown, unknown>>(
  decoder: TDecoder,
  value: unknown
): DecoderInput<TDecoder> {
  void decoder;
  return value as DecoderInput<TDecoder>;
}

function getFieldSql(field: SQLCarrier): SQLInternal | undefined {
  if (field.sql && is(field.sql, SQL)) {
    return field.sql as SQLInternal;
  }

  if (typeof field.getSQL === 'function') {
    const sqlValue = field.getSQL();
    if (is(sqlValue, SQL)) {
      return sqlValue as SQLInternal;
    }
  }

  return undefined;
}

function findColumnInSql(sqlValue: SQL | undefined): AnyColumn | undefined {
  return sqlValue?.queryChunks.find((chunk: unknown) => is(chunk, Column)) as
    | AnyColumn
    | undefined;
}

// Drizzle's default decoder, shared by every SQL that has no mapWith().
const defaultSqlDecoder = (sql.empty() as SQLInternal).decoder;

function isEmptyStringChunk(chunk: unknown): boolean {
  return (
    is(chunk, StringChunk) && chunk.value.every((part) => part.trim() === '')
  );
}

/**
 * Return the column when the SQL is only `sql\`${column}\``. Expressions that
 * merely mention a column, such as `extract(hour from ${column})`, return
 * undefined.
 */
function singleColumnInSql(sqlValue: SQL | undefined): AnyColumn | undefined {
  if (!sqlValue) return undefined;
  const chunks = sqlValue.queryChunks.filter(
    (chunk: unknown) => !isEmptyStringChunk(chunk)
  );
  return chunks.length === 1 && is(chunks[0], Column)
    ? (chunks[0] as AnyColumn)
    : undefined;
}

export function resolveFieldDecoder(
  field: unknown
): DriverValueDecoder<unknown, unknown> {
  if (is(field, Column)) {
    return field;
  }

  if (is(field, SQL)) {
    return (field as SQLInternal).decoder;
  }

  if (is(field, Subquery)) {
    // A scalar subquery has one field, which decodes its value.
    const [selected] = Object.values(field._.selectedFields);
    return selected === undefined
      ? passthroughDecoder
      : resolveFieldDecoder(selected);
  }

  const fieldSql = getFieldSql(field as SQLCarrier);

  // `sql\`${customColumn}\`.as('x')` without mapWith() still decodes with the
  // column. Any other expression uses its own decoder, as in stock Drizzle.
  if (fieldSql?.decoder === defaultSqlDecoder) {
    const column = singleColumnInSql(fieldSql);
    if (is(column, PgCustomColumn)) {
      return column;
    }
  }

  return fieldSql?.decoder ?? passthroughDecoder;
}

function trackNullifyTarget(
  nullifyMap: NullifyMap,
  objectName: string,
  tableName: string,
  value: unknown
): void {
  if (!Object.hasOwn(nullifyMap, objectName)) {
    assignOwnProperty(
      nullifyMap,
      objectName,
      value === null ? tableName : false
    );
    return;
  }

  if (
    nullifyMap[objectName] &&
    (nullifyMap[objectName] !== tableName || value !== null)
  ) {
    nullifyMap[objectName] = false;
  }
}

type InetValue = {
  ip_type: 1 | 2;
  address: bigint | number;
  mask: number;
};

/**
 * Match the plain object DuckDB returns for INET values, so structs that
 * happen to have an `address` field are left alone.
 */
function isInetValue(value: unknown): value is InetValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const inet = value as Record<string, unknown>;
  return (
    Object.keys(inet).length === 3 &&
    (inet.ip_type === 1 || inet.ip_type === 2) &&
    (typeof inet.address === 'bigint' || Number.isSafeInteger(inet.address)) &&
    typeof inet.mask === 'number'
  );
}

function formatIpv4(address: bigint): string {
  return [24n, 16n, 8n, 0n]
    .map((shift) => ((address >> shift) & 255n).toString())
    .join('.');
}

/** Format IPv6 the way DuckDB casts INET to VARCHAR. */
function formatIpv6(address: bigint): string {
  const groups = Array.from({ length: 8 }, (_, index) =>
    Number((address >> BigInt(112 - index * 16)) & 0xffffn)
  );
  const leadingZeros = (count: number) =>
    groups.slice(0, count).every((group) => group === 0);

  // IPv4 mapped (::ffff:a.b.c.d) and compatible (::a.b.c.d) addresses keep
  // their last 32 bits in dotted form.
  const dotted =
    (leadingZeros(5) && groups[5] === 0xffff) ||
    (leadingZeros(6) && groups[6] !== 0);
  const hexGroups = dotted ? groups.slice(0, 6) : groups;

  let runStart = -1;
  let runLength = 0;
  for (let index = 0; index < hexGroups.length; ) {
    if (hexGroups[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < hexGroups.length && hexGroups[end] === 0) end += 1;
    if (end - index > runLength) {
      runStart = index;
      runLength = end - index;
    }
    index = end;
  }

  const hex = hexGroups.map((group) => group.toString(16));
  let text =
    runLength >= 2
      ? `${hex.slice(0, runStart).join(':')}::${hex.slice(runStart + runLength).join(':')}`
      : hex.join(':');

  if (dotted) {
    text += `${text.endsWith(':') ? '' : ':'}${formatIpv4(address & 0xffffffffn)}`;
  }
  return text;
}

export function normalizeInet(value: unknown): unknown {
  if (!isInetValue(value)) {
    return value;
  }

  const address = BigInt(value.address);
  if (value.ip_type === 1) {
    if (address < 0n || address > 0xffffffffn) {
      return value;
    }
    const suffix = value.mask !== 32 ? `/${value.mask}` : '';
    return `${formatIpv4(address)}${suffix}`;
  }

  // DuckDB stores IPv6 as a signed HUGEINT offset by 2^127.
  const unsigned = address + (1n << 127n);
  if (unsigned < 0n || unsigned >= 1n << 128n) {
    return value;
  }
  const suffix = value.mask !== 128 ? `/${value.mask}` : '';
  return `${formatIpv6(unsigned)}${suffix}`;
}

/**
 * The driver reads DuckDB's infinite timestamps as these strings, since a
 * Date cannot hold them. Decoders keep them instead of an invalid Date.
 */
export function isInfiniteTimestamp(value: unknown): value is string {
  return value === 'infinity' || value === '-infinity';
}

export function normalizeTimestampString(
  value: unknown,
  withTimezone: boolean
): string | unknown {
  if (isInfiniteTimestamp(value)) {
    return value;
  }
  if (value instanceof Date) {
    const micros = dateSubMillisecondMicros(value);
    const digits = micros
      ? String(micros).padStart(3, '0').replace(/0+$/, '')
      : '';
    // The date part of an extended ISO year, such as +010000, is not SQL.
    const time = value.toISOString().split('T')[1]!.replace('Z', digits);
    const text = `${dateStringFromDate(value)} ${time}`;
    return withTimezone ? `${text}+00` : text;
  }
  if (typeof value === 'string') {
    const normalized = value.replace('T', ' ');
    const hasTimezoneSuffix = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(
      normalized.trim()
    );
    if (withTimezone) {
      return hasTimezoneSuffix ? normalized : `${normalized}+00`;
    }
    return normalized.replace(/(?:Z|[+-]\d{2}(?::?\d{2})?)$/, '');
  }
  return value;
}

export function normalizeTimestamp(
  value: unknown,
  withTimezone: boolean
): Date | unknown {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    const hasOffset =
      value.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(value.trim());
    const spaced = value.replace(' ', 'T');
    const normalized = withTimezone || hasOffset ? spaced : `${spaced}+00`;
    return new Date(normalized);
  }
  return value;
}

export function normalizeDateString(value: unknown): string | unknown {
  if (value instanceof Date) {
    // toISOString() prints years outside 0001-9999 as +010000 or -000043.
    return dateStringFromDate(value);
  }
  if (typeof value === 'string') {
    return value === 'infinity' || value === '-infinity'
      ? value
      : value.slice(0, 10);
  }
  return value;
}

export function normalizeDateValue(value: unknown): Date | unknown {
  if (value instanceof Date) {
    return value;
  }
  if (isInfiniteTimestamp(value)) {
    return value;
  }
  if (typeof value === 'string') {
    return new Date(`${value.slice(0, 10)}T00:00:00Z`);
  }
  return value;
}

export function normalizeTime(value: unknown): string | unknown {
  if (typeof value === 'bigint') {
    return timeFromMicros(value);
  }
  if (value instanceof Date) {
    return value.toISOString().split('T')[1]!.replace('Z', '');
  }
  if (isTimeTzValue(value)) {
    return timeTzToString(value.micros, value.offset);
  }
  return value;
}

/** Nested TIMETZ values. Top-level ones already arrive as DuckDB's text. */
function isTimeTzValue(
  value: unknown
): value is { micros: bigint; offset: number } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'offset' in value &&
    'micros' in value &&
    typeof value.micros === 'bigint' &&
    typeof value.offset === 'number'
  );
}

/**
 * DuckDB returns INTERVAL values as `{ months, days, micros }`. Format them
 * the way DuckDB casts an INTERVAL to VARCHAR, for example
 * `1 year 2 months 3 days 04:05:06`, which DuckDB and Postgres parse back.
 */
export function normalizeInterval(value: unknown): string | unknown {
  if (
    value &&
    typeof value === 'object' &&
    'days' in value &&
    'months' in value
  ) {
    const { months, days, micros } = value as {
      months: number;
      days: number;
      micros?: number | string | bigint;
    };
    return intervalToString(Number(months), Number(days), BigInt(micros ?? 0));
  }
  return value;
}

/**
 * INET values arrive as plain objects. Only convert them for INET columns and
 * for SQL without a column type. A typed STRUCT column with the same three
 * fields keeps its value.
 */
function decodesInet(decoder: DriverValueDecoder<unknown, unknown>): boolean {
  if (is(decoder, PgInet)) return true;
  if (is(decoder, Column)) {
    // 'unknown' is the stand-in column exposeSubqueryFields() gives untyped
    // SQL fields of a subquery.
    const type = decoder.getSQLType().trim().toUpperCase();
    return type === 'INET' || type === 'UNKNOWN';
  }
  return true;
}

/**
 * Convert a node-api value into the input the column's decoder expects, such
 * as DuckDB's text for TIME and INTERVAL values. Decoding stays separate, so
 * Drizzle's relational mapper can decode the normalized value itself.
 */
function compileValueNormalizer(
  decoder: DriverValueDecoder<unknown, unknown>
): (value: unknown) => unknown {
  if (is(decoder, PgArray)) {
    // The items of an array column need what a scalar column does.
    const item = compileValueNormalizer(decoder.baseColumn as Column);
    return (value) => (Array.isArray(value) ? value.map(item) : value);
  }
  const inet = decodesInet(decoder) ? normalizeInet : (value: unknown) => value;
  let normalize: (value: unknown) => unknown = (value) => value;
  if (is(decoder, PgTimestampString)) {
    normalize = (value) =>
      normalizeTimestampString(value, decoder.withTimezone);
  } else if (is(decoder, PgTimestamp)) {
    normalize = (value) =>
      isInfiniteTimestamp(value)
        ? value
        : normalizeTimestamp(value, decoder.withTimezone);
  } else if (is(decoder, PgDateString)) {
    normalize = normalizeDateString;
  } else if (is(decoder, PgDate)) {
    normalize = normalizeDateValue;
  } else if (is(decoder, PgTime)) {
    normalize = normalizeTime;
  } else if (is(decoder, PgInterval)) {
    normalize = normalizeInterval;
  }
  return (value) => (value === null ? null : normalize(inet(value)));
}

function compileValueMapper(
  decoder: DriverValueDecoder<unknown, unknown>
): (value: unknown) => unknown {
  if (is(decoder, PgArray)) {
    const item = compileValueMapper(decoder.baseColumn as Column);
    return (value) =>
      Array.isArray(value)
        ? value.map(item)
        : value === null
          ? null
          : decoder.mapFromDriverValue(value as unknown[] | string);
  }
  const normalize = compileValueNormalizer(decoder);
  if (is(decoder, PgTimestamp) || is(decoder, PgDate)) {
    // Dates are final, and infinite values keep DuckDB's text.
    return (value) => {
      const normalized = normalize(value);
      return normalized === null ||
        normalized instanceof Date ||
        isInfiniteTimestamp(normalized)
        ? normalized
        : decoder.mapFromDriverValue(toDecoderInput(decoder, normalized));
    };
  }
  return (value) => {
    const normalized = normalize(value);
    return normalized === null
      ? null
      : decoder.mapFromDriverValue(toDecoderInput(decoder, normalized));
  };
}

/**
 * Normalize the top-level values of relational query rows (`db.query`) in
 * place. Drizzle decodes them afterwards with each field's decoder, so they
 * must arrive the way flat selects see them. JSON relation fields are left
 * alone.
 */
export function compileRelationalRowNormalizer(
  selection: readonly RelationalSelectionItem[]
): (row: unknown[]) => void {
  const normalizers = selection.map((item) =>
    item.isJson
      ? undefined
      : compileValueNormalizer(resolveFieldDecoder(item.field))
  );
  return (row) => {
    for (let index = 0; index < normalizers.length; index += 1) {
      const normalize = normalizers[index];
      if (normalize) row[index] = normalize(row[index]);
    }
  };
}

/** The part of Drizzle's relational query selection the driver reads. */
export interface RelationalSelectionItem {
  isJson: boolean;
  field: unknown;
}

function assignResultPath(
  result: ResultRow,
  path: string[],
  value: unknown
): void {
  if (path.length === 0) {
    return;
  }

  let node = result;
  for (
    let pathChunkIndex = 0;
    pathChunkIndex < path.length - 1;
    pathChunkIndex += 1
  ) {
    const pathChunk = path[pathChunkIndex] as string;

    if (!Object.hasOwn(node, pathChunk)) {
      assignOwnProperty(node, pathChunk, {});
    }

    node = node[pathChunk] as ResultRow;
  }

  assignOwnProperty(node, path[path.length - 1] as string, value);
}

export function mapResultRow<TResult>(
  columns: SelectedFieldsOrdered<AnyColumn>,
  row: unknown[],
  joinsNotNullableMap: Record<string, boolean> | undefined
): TResult {
  return compileResultMapper<TResult>(columns, joinsNotNullableMap)(row);
}

/** Resolve stable field metadata once, before mapping any result rows. */
export function compileResultMapper<TResult>(
  columns: SelectedFieldsOrdered<AnyColumn>,
  joinsNotNullableMap?: Record<string, boolean>
): (row: unknown[]) => TResult {
  const plan = columns.map(({ path, field }) => {
    let tableName: string | undefined;
    if (joinsNotNullableMap && path.length === 2) {
      const column = is(field, Column)
        ? field
        : is(field, SQL.Aliased)
          ? findColumnInSql(getFieldSql(field as SQLCarrier))
          : undefined;
      if (column) tableName = getTableName(column.table);
    }
    return {
      path: [...path],
      map: compileValueMapper(resolveFieldDecoder(field)),
      tableName,
    };
  });
  const flat = plan.every(({ path }) => path.length === 1);
  const hasNullifyTargets = plan.some(
    ({ tableName }) => tableName !== undefined
  );

  return (row) => {
    const result: ResultRow = {};
    const nullifyMap = hasNullifyTargets
      ? (Object.create(null) as NullifyMap)
      : undefined;
    for (let index = 0; index < plan.length; index += 1) {
      const { path, map, tableName } = plan[index]!;
      const value = map(row[index]);
      if (flat) assignOwnProperty(result, path[0]!, value);
      else assignResultPath(result, path, value);
      if (nullifyMap && tableName !== undefined) {
        trackNullifyTarget(nullifyMap, path[0]!, tableName, value);
      }
    }
    if (nullifyMap) {
      for (const [name, tableName] of Object.entries(nullifyMap)) {
        if (typeof tableName === 'string' && !joinsNotNullableMap![tableName]) {
          assignOwnProperty(result, name, null);
        }
      }
    }
    return result as TResult;
  };
}
