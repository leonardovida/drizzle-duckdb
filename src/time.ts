const MICROS_PER_DAY = 86_400_000_000n;
/** DuckDB uses the positive and negative values of this sentinel for infinity. */
export const TIMESTAMP_INFINITY_MICROS = 9_223_372_036_854_775_807n;

/**
 * A JS Date keeps milliseconds, but DuckDB timestamps carry microseconds. The
 * client records the digits it drops for each Date it reads, so string mode
 * columns can print the stored value exactly.
 *
 * The main entry point and `/helpers` are separate bundles, each with its own
 * copy of this module. The client and the columns must still see one map.
 */
const DROPPED_MICROS = Symbol.for('drizzle-duckdb:dropped-micros');
const shared = globalThis as { [DROPPED_MICROS]?: WeakMap<Date, number> };
const droppedMicros = (shared[DROPPED_MICROS] ??= new WeakMap());

export function rememberDroppedMicros(date: Date, micros: number): void {
  droppedMicros.set(date, micros);
}

/** Microseconds below the Date's millisecond, as read from DuckDB. */
export function dateSubMillisecondMicros(date: Date): number {
  return droppedMicros.get(date) ?? 0;
}

/** Microseconds since the Unix epoch, including digits a Date drops. */
export function dateToMicros(date: Date): bigint {
  return (
    BigInt(date.getTime()) * 1000n + BigInt(dateSubMillisecondMicros(date))
  );
}

function twoDigits(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function pad(value: bigint, length: number): string {
  return value.toString().padStart(length, '0');
}

/**
 * Format bigint TIME microseconds as HH:MM:SS.mmm, adding the microsecond
 * digits only when the value has sub-millisecond precision.
 */
export function timeFromMicros(value: bigint): string {
  if (value < 0n || value > MICROS_PER_DAY) {
    // Values outside a DuckDB TIME range keep the previous Date based
    // wrapping and RangeError behavior.
    const date = new Date(Number(value) / 1000);
    return date.toISOString().split('T')[1]!.replace('Z', '');
  }

  // A day of microseconds is a safe integer, and number arithmetic is faster.
  const time = Number(value);
  const micros = time % 1_000_000;
  const seconds = (time - micros) / 1_000_000;
  const digits = String(1_000_000 + micros);
  const fraction = micros % 1000 === 0 ? digits.slice(1, 4) : digits.slice(1);

  return `${twoDigits(Math.floor(seconds / 3600))}:${twoDigits(
    Math.floor(seconds / 60) % 60
  )}:${twoDigits(seconds % 60)}.${fraction}`;
}

/** Format bigint TIME_NS nanoseconds as HH:MM:SS.nnnnnnnnn. */
export function timeFromNanos(value: bigint): string {
  const [clock, fraction] = timeFromMicros(value / 1000n).split('.');
  return `${clock}.${fraction!.padEnd(6, '0')}${pad(value % 1000n, 3)}`;
}

/** Format a TIMETZ the way DuckDB prints it, for example 12:00:00.5-02. */
export function timeTzToString(micros: bigint, offsetSeconds: number): string {
  // timeFromMicros() always prints a fraction, so this cannot trim seconds.
  const time = timeFromMicros(micros).replace(/\.?0+$/, '');
  const abs = Math.abs(offsetSeconds);
  const parts = [Math.floor(abs / 3600), Math.floor(abs / 60) % 60, abs % 60];
  while (parts.length > 1 && parts.at(-1) === 0) parts.pop();
  const offset = parts.map((part) => String(part).padStart(2, '0')).join(':');
  return `${time}${offsetSeconds < 0 ? '-' : '+'}${offset}`;
}

const TIMESTAMP_STRING_PATTERN =
  /^(\d{4,6})-(\d{2})-(\d{2})( \(BC\))?(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

export interface TimestampStringParts {
  date: string;
  isoDate: string;
  time?: string;
  fraction?: string;
  /** `Z` or a `+HH:MM` / `-HH:MM` offset. */
  offset?: string;
}

function normalizeOffset(offset: string): string {
  if (offset.toUpperCase() === 'Z') {
    return 'Z';
  }
  const digits = offset.slice(1).replace(':', '');
  return `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`;
}

/**
 * Split an ISO-like timestamp string (`YYYY-MM-DD[( |T)HH:MM[:SS[.f]]][offset]`)
 * into its parts. Offsets may be `Z`, `+HH`, `+HHMM` or `+HH:MM`.
 */
export function parseTimestampString(
  value: string
): TimestampStringParts | undefined {
  const match = TIMESTAMP_STRING_PATTERN.exec(value.trim());
  if (!match) {
    return undefined;
  }

  const [, yyyy, mm, dd, era, time, fraction, offset] = match;
  // JS normalizes February 30 and April 31 into the next month. Validate
  // before applying the offset, which can legitimately cross a day boundary.
  const year = era ? 1 - Number(yyyy) : Number(yyyy);
  const month = Number(mm);
  const day = Number(dd);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days =
    month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days ||
    (era && Number(yyyy) === 0)
  ) {
    throw new Error(`Invalid timestamp string: ${value}`);
  }
  // DuckDB prints 1 BC as 0001 (BC). ECMAScript uses year zero and
  // requires a sign and six digits outside the 0000..9999 range.
  const isoYear =
    year >= 0 && year <= 9999
      ? String(year).padStart(4, '0')
      : (year < 0 ? '-' : '+') + String(Math.abs(year)).padStart(6, '0');
  return {
    date: `${yyyy}-${mm}-${dd}${era ?? ''}`,
    isoDate: `${isoYear}-${mm}-${dd}`,
    time,
    fraction,
    offset: offset ? normalizeOffset(offset) : undefined,
  };
}

/**
 * Build a string that `new Date()` parses, treating a missing offset as UTC.
 * Strings outside the ISO-like shape keep the older best effort handling.
 */
export function timestampStringToDateInput(
  value: string,
  parts: TimestampStringParts | undefined = parseTimestampString(value)
): string {
  if (parts) {
    const time = parts.time ?? '00:00';
    const fraction = parts.fraction ? `.${parts.fraction}` : '';
    return `${parts.isoDate}T${time}${fraction}${parts.offset ?? 'Z'}`;
  }

  const normalized =
    !value.includes('T') && value.includes(' ')
      ? value.replace(' ', 'T')
      : value;
  return normalized.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(normalized)
    ? normalized
    : `${normalized}Z`;
}

// The date prefix of an extended ISO year has a different length.
function utcClockTime(date: Date): string {
  return date.toISOString().split('T')[1]!.slice(0, 8);
}

/**
 * Rewrite parsed timestamp parts as a UTC wall time (`YYYY-MM-DD HH:MM:SS`
 * plus the original fractional digits, without an offset). A missing offset
 * is read as UTC. Offsets are whole minutes, so the fraction is unchanged.
 */
export function utcTimestampString(
  parts: TimestampStringParts
): string | undefined {
  const date = new Date(
    `${parts.isoDate}T${parts.time ?? '00:00'}${parts.offset ?? 'Z'}`
  );
  if (isNaN(date.getTime())) {
    return undefined;
  }
  const base = `${dateStringFromDate(date)} ${utcClockTime(date)}`;
  return parts.fraction ? `${base}.${parts.fraction}` : base;
}

/**
 * Format microseconds since the Unix epoch the way DuckDB prints a
 * TIMESTAMP: trailing fractional zeros are trimmed. `withTimezone` appends
 * `+00` because the value is rendered in UTC.
 */
export function timestampStringFromMicros(
  micros: bigint,
  withTimezone: boolean
): string {
  let seconds = micros / 1_000_000n;
  let fraction = micros % 1_000_000n;
  if (fraction < 0n) {
    seconds -= 1n;
    fraction += 1_000_000n;
  }
  const date = new Date(Number(seconds) * 1000);
  const time = utcClockTime(date);
  const digits =
    fraction === 0n ? '' : `.${pad(fraction, 6).replace(/0+$/, '')}`;
  const [day, era] = splitEra(dateStringFromDate(date));
  return `${day}${era} ${time}${digits}${withTimezone ? '+00' : ''}`;
}

function splitEra(text: string): [string, string] {
  return text.endsWith(' (BC)') ? [text.slice(0, -5), ' (BC)'] : [text, ''];
}

/**
 * Format a Date's UTC day the way DuckDB prints a DATE. Years past 9999 keep
 * all their digits and years before 1 AD use the `(BC)` suffix, where
 * `toISOString()` would print `+010000` or `-000001`.
 */
export function dateStringFromDate(value: Date): string {
  const year = value.getUTCFullYear();
  const bc = year <= 0;
  const month = String(value.getUTCMonth() + 1).padStart(2, '0');
  const day = String(value.getUTCDate()).padStart(2, '0');
  const text = `${String(bc ? 1 - year : year).padStart(4, '0')}-${month}-${day}`;
  return bc ? `${text} (BC)` : text;
}

// What drizzle-orm sends for a Date outside years 1 to 9999: rc.5 an extended
// ISO string, later versions Postgres text such as 0044-03-15T00:00:00.000Z BC.
const DRIZZLE_ERA_TEXT =
  /^(?:([+-]\d{6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)|(\d{4,6}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}\.\d{3})Z BC)$/;

/** Rewrite drizzle-orm's text for a far past or future Date as DuckDB text. */
export function duckDbTimestampText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const match = DRIZZLE_ERA_TEXT.exec(value);
  if (!match) return value;
  const [, iso, bcDay, bcTime] = match;
  if (iso === undefined) return `${bcDay} (BC) ${bcTime}+00`;
  return timestampStringFromMicros(dateToMicros(new Date(iso)), true);
}

function pluralUnit(value: number, unit: string): string {
  return `${value} ${unit}${Math.abs(value) === 1 ? '' : 's'}`;
}

/**
 * Format INTERVAL parts the way DuckDB casts an INTERVAL to VARCHAR, for
 * example `1 year 2 months 3 days 04:05:06.5`. DuckDB parses this text back.
 */
export function intervalToString(
  months: number,
  days: number,
  micros: bigint
): string {
  const parts: string[] = [];
  const years = Math.trunc(months / 12);
  const extraMonths = months - years * 12;
  if (years !== 0) parts.push(pluralUnit(years, 'year'));
  if (extraMonths !== 0) parts.push(pluralUnit(extraMonths, 'month'));
  if (days !== 0) parts.push(pluralUnit(days, 'day'));
  if (micros !== 0n) {
    const negative = micros < 0n;
    const abs = negative ? -micros : micros;
    const hours = abs / 3_600_000_000n;
    const minutes = (abs / 60_000_000n) % 60n;
    const seconds = (abs / 1_000_000n) % 60n;
    const fraction = pad(abs % 1_000_000n, 6).replace(/0+$/, '');
    parts.push(
      `${negative ? '-' : ''}${pad(hours, 2)}:${pad(minutes, 2)}:${pad(
        seconds,
        2
      )}${fraction ? `.${fraction}` : ''}`
    );
  }
  return parts.length > 0 ? parts.join(' ') : '00:00:00';
}

/** Sub-millisecond microseconds carried by a fractional seconds string. */
export function subMillisecondMicros(fraction: string | undefined): bigint {
  if (!fraction || fraction.length <= 3) {
    return 0n;
  }
  return BigInt(fraction.slice(3, 6).padEnd(3, '0'));
}
