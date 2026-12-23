import {
  Column,
  SQL,
  Subquery,
  getColumnTable,
  getOriginalColumnFromAlias,
  getTableName,
  is,
  sql,
  type DriverValueDecoder,
} from 'drizzle-orm';
import {
  PgTable,
  customType,
  pgTable,
  type SelectedFields,
} from 'drizzle-orm/pg-core';
import { resolveFieldDecoder } from './result-mapper.ts';
import { assignOwnProperty } from '../own-property.ts';

function mapEntries(
  obj: Record<string, unknown>,
  prefix?: string,
  fullJoin = false
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    // Skip methods such as enableRLS while retaining same-named columns.
    if (typeof value === 'function') continue;
    const qualified = prefix ? `${prefix}.${key}` : key;
    let field: unknown = value;
    if (is(value, Subquery)) {
      // A scalar subquery renders with its own alias. Its fields refer back
      // to the subquery, so walking them would never end.
      field = value;
    } else if (is(value, Column) && value.isAlias) {
      // column.as('x') renders as its alias, which only exists once the
      // original column is selected under that name.
      const original = getOriginalColumnFromAlias(value);
      field = sql`${original}`.mapWith(original).as(value.name);
    } else if (is(value, Column)) {
      const alias = fullJoin
        ? `${getTableName(getColumnTable(value))}.${value.name}`
        : qualified;
      field = sql`${value}`.mapWith(value).as(alias);
    } else if (is(value, SQL)) {
      let alias = qualified;
      if (fullJoin) {
        const column = value
          .getSQL()
          .queryChunks.find((chunk) => is(chunk, Column));
        const table = column && getTableName(getColumnTable(column));
        alias = table ? `${table}.${key}` : key;
      }
      field = value.as(alias);
    } else if (
      value !== null &&
      typeof value === 'object' &&
      !is(value, SQL.Aliased)
    ) {
      field = mapEntries(value as Record<string, unknown>, qualified, fullJoin);
    }
    assignOwnProperty(result, key, field);
  }
  return result;
}

export function aliasFields(
  fields: SelectedFields,
  fullJoin = false
): SelectedFields {
  return mapEntries(fields, undefined, fullJoin) as SelectedFields;
}

/**
 * A view of `column` named `name`. Drizzle's subquery proxy points its table
 * at the subquery alias, so it renders as "sq"."name".
 */
function renamedColumn(column: Column, name: string): Column {
  return new Proxy(column, {
    get(target, prop, receiver) {
      if (prop === 'name') return name;
      if (prop === 'keyAsName') return false;
      return Reflect.get(target, prop, receiver);
    },
  });
}

// Stand-in table for SQL fields. The subquery proxy replaces its name with the
// subquery alias.
const sqlFieldTable = pgTable('duckdb_sql_field', {});

/** A column named `name` that decodes with `decoder`. */
function sqlFieldColumn(
  name: string,
  decoder: DriverValueDecoder<unknown, unknown>
): Column {
  const builder = customType<{ data: unknown; driverData: unknown }>({
    dataType: () => 'unknown',
    fromDriver: (value) => decoder.mapFromDriverValue(value),
  })(name) as unknown as { build(table: PgTable): Column };
  return builder.build(sqlFieldTable);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Fields a subquery, CTE or view built by this driver exposes to the outer
 * query.
 *
 * Drizzle references an aliased field of a subquery by its bare alias, and
 * aliasFields() aliases every field. A bare "id" is ambiguous as soon as
 * another joined source has an `id` column. Exposing each aliased field as a
 * column named after its alias makes Drizzle render "sq"."id", the way stock
 * pg-core references subquery columns. The field keeps its decoder.
 */
export function exposeSubqueryFields<T extends Record<string, unknown>>(
  fields: T
): T {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (is(value, SQL.Aliased) || is(value, Subquery)) {
        const name = is(value, Subquery) ? value._.alias : value.fieldAlias;
        const decoder = resolveFieldDecoder(value);
        return [
          key,
          is(decoder, Column)
            ? renamedColumn(decoder, name)
            : sqlFieldColumn(name, decoder),
        ];
      }
      if (isPlainObject(value)) {
        return [key, exposeSubqueryFields(value)];
      }
      return [key, value];
    })
  ) as T;
}
