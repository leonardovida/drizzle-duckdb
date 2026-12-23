import { sql } from 'drizzle-orm';
import { pgTable, text } from 'drizzle-orm/pg-core';

// Only an encoder. The table never appears in SQL. Catalog names and named
// text options such as "{1,2}" must bypass untyped Postgres array parsing.
const scalar = pgTable('text_parameter', { value: text('value') }).value;

export function textParam(value: string) {
  return sql.param(value, scalar);
}
