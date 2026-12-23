import type { Column } from 'drizzle-orm';

/**
 * The DuckDB type to give the text items of a pg-core array column, such as
 * `timestamp().array()`. Drizzle encodes those items as strings, and DuckDB
 * does not compare a VARCHAR[] parameter with a TIMESTAMP[] column the way it
 * compares a VARCHAR one with a TIMESTAMP. Returns undefined for items that
 * already bind with a comparable type, and for enums, whose type may not
 * exist in the database.
 */
export function pgArrayItemType(column: Column): string | undefined {
  const type = column.getSQLType().trim().toLowerCase();
  const time = /^(timestamp|time)(?:\s*\(\d+\))?( with time zone)?$/.exec(type);
  if (time) return `${time[1]!.toUpperCase()}${time[2] ? 'TZ' : ''}`;
  if (/^interval\b/.test(type)) return 'INTERVAL';
  if (type === 'date' || type === 'uuid' || type === 'inet') {
    return type.toUpperCase();
  }
  // A bare numeric() is DECIMAL(18, 3) in DuckDB. The column in the database
  // can have a larger scale, so a cast to it could drop digits.
  const numeric = /^numeric\s*(\(\s*\d+\s*(?:,\s*\d+\s*)?\))$/.exec(type);
  return numeric ? `DECIMAL${numeric[1]}` : undefined;
}

/** `[]` for each dimension of a pg-core array column. */
export function arraySuffix(column: Column): string {
  return '[]'.repeat(
    (column as Column & { dimensions?: number }).dimensions ?? 0
  );
}
