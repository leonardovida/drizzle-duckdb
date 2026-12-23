import { DuckDBInstance } from '@duckdb/node-api';
import { sql } from 'drizzle-orm';
import { numeric, pgTable } from 'drizzle-orm/pg-core';
import { expect, test } from 'vitest';
import { drizzle, executeArraysOnClient } from '../src/index.ts';

test('exact results match node-api text for every DECIMAL storage width', async () => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  const db = drizzle(connection, { decimalMode: 'string' });
  try {
    // Include a scale greater than the number of significant digits, a
    // negative fraction, integer scale, trailing zeroes and 128-bit values.
    await db.execute(sql`create table amounts as
      select i,
        case when i % 3 <> 0 then -0.003::decimal(4,3) end as tiny,
        (i - 2200)::decimal(9,0) as whole,
        -123456789012.340000::decimal(18,6) as wide,
        '0.00000000000000000000000000000000000001'::decimal(38,38) as smallest,
        '-9999999999999999999999999999.0000000001'::decimal(38,10) as huge
      from range(4097) t(i)`);
    const statement = 'select * exclude (i) from amounts order by i';
    const query = sql.raw(statement);
    // CAST AS VARCHAR omits the leading zero for DECIMAL(38,38). Compare
    // with the original node-api formatter used by the driver.
    const native = await connection.runAndReadAll(statement);
    const names = native.columnNames();
    const expected = native
      .getRows()
      .map((row) =>
        Object.fromEntries(
          row.map((value, i) => [
            names[i]!,
            value === null ? null : String(value),
          ])
        )
      );
    expect(await db.execute(query)).toEqual(expected);
    const arrayResult = await executeArraysOnClient(connection, statement, [], {
      exactDecimals: true,
    });
    expect(arrayResult.exactDecimalColumns).toEqual([0, 1, 2, 3, 4]);
    expect(arrayResult.rows).toEqual(expected.map(Object.values));
    const batches = [];
    for await (const batch of db.executeBatches(query, { rowsPerChunk: 2048 }))
      batches.push(batch);
    expect(batches.map((batch) => batch.length)).toEqual([2048, 2048, 1]);
    expect(batches.flat()).toEqual(expected);
    expect(await db.executeArrow(query)).toEqual(
      Object.fromEntries(
        arrayResult.columns.map((name) => [
          name,
          expected.map((row) => row[name]),
        ])
      )
    );
    const table = pgTable('amounts', {
      huge: numeric('huge', { precision: 38, scale: 10 }),
    });
    expect(await db.select().from(table).limit(2)).toEqual([
      { huge: expected[0]!.huge },
      { huge: expected[1]!.huge },
    ]);
  } finally {
    await db.close();
    instance.closeSync();
  }
});

test('streamed objects keep duplicate aliases, special keys and nested values across splits', async () => {
  const db = await drizzle(':memory:', { pool: false, decimalMode: 'string' });
  try {
    const query = sql`select i as id, i + 1 as id, i + 2 as id_1,
      struct_pack(n := -0.010::decimal(9,3)) as "__proto__",
      timestamp_ns '2025-02-01 01:02:03.123456789' as ts
      from range(4201) t(i) order by i`;
    const batches = [];
    for await (const batch of db.executeBatches(query, { rowsPerChunk: 1500 }))
      batches.push(batch);
    expect(batches.map((batch) => batch.length)).toEqual([1500, 1500, 1201]);
    const rows = batches.flat();
    for (const i of [0, 1499, 1500, 2047, 2048, 3000, 4096, 4200]) {
      expect(Object.getPrototypeOf(rows[i])).toBe(Object.prototype);
      expect(rows[i]).toEqual({
        id: BigInt(i),
        id_2: BigInt(i + 1),
        id_1: BigInt(i + 2),
        ['__proto__']: { n: '-0.010' },
        ts: '2025-02-01 01:02:03.123456789',
      });
    }
    for await (const batch of db.executeBatches(query, { rowsPerChunk: 1 })) {
      expect(batch).toEqual([rows[0]]);
      break;
    }
    expect(await db.execute(sql`select 1 as n`)).toEqual([{ n: 1 }]);
  } finally {
    await db.close();
  }
});
