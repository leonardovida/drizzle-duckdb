import { is, Param, Placeholder, sql, type SQL } from 'drizzle-orm';

/**
 * A LIMIT or OFFSET value as an integer literal. DuckDB rejects a parameter
 * there in a correlated subquery. A placeholder becomes a param whose value
 * is SQL, which the session inlines when the prepared query runs. Any other
 * value, such as a SQL expression, is returned as it is.
 */
export function inlineCount(value: unknown, clause: string): unknown {
  if (Number.isSafeInteger(value)) return sql.raw(String(value));
  return is(value, Placeholder)
    ? new Param(value, inlinedCountEncoder(clause))
    : value;
}

/** Encodes a LIMIT or OFFSET placeholder value as an integer literal. */
function inlinedCountEncoder(clause: string): {
  mapToDriverValue: (value: unknown) => SQL;
} {
  return {
    mapToDriverValue: (value) => {
      const count =
        typeof value === 'string' && /^\d+$/.test(value.trim())
          ? BigInt(value.trim())
          : value;
      if (
        !(typeof count === 'bigint' && count >= 0n) &&
        !(Number.isSafeInteger(count) && (count as number) >= 0)
      ) {
        throw new Error(
          `Invalid ${clause} placeholder value ${String(value)}: relational queries and subqueries need a non-negative integer.`
        );
      }
      return sql.raw(String(count));
    },
  };
}
