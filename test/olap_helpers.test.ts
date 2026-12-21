import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance, version as duckDbVersion } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { sql, type SQL } from 'drizzle-orm';
import {
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  expectTypeOf,
  test,
} from 'vitest';
import {
  anyValue,
  avgN,
  countN,
  denseRank,
  drizzle,
  lag,
  lanceFts,
  lanceHybridSearch,
  lanceVectorSearch,
  lead,
  median,
  motherDuckReadAvro,
  motherDuckReadCsvAuto,
  motherDuckReadJsonAuto,
  motherDuckReadParquet,
  motherDuckTableFunction,
  olap,
  percentileCont,
  rank,
  rowNumber,
  sumDistinctN,
  sumN,
} from '../src';
import type { DuckDBDatabase } from '../src';
import { DuckDBDialect } from '../src/dialect.ts';

const numbers = pgTable('olap_numbers', {
  id: integer('id').primaryKey(),
  val: integer('val').notNull(),
});

const windowed = pgTable('olap_windowed', {
  id: integer('id').primaryKey(),
  amount: integer('amount').notNull(),
});

const sales = pgTable('olap_sales', {
  region: text('region').notNull(),
  product: text('product').notNull(),
  qty: integer('qty').notNull(),
});

let connection: DuckDBConnection;
let db: DuckDBDatabase;

beforeAll(async () => {
  const instance = await DuckDBInstance.create(':memory:');
  connection = await instance.connect();
  db = drizzle(connection);

  await db.execute(sql`
    create table if not exists ${numbers} (
      id integer primary key,
      val integer not null
    )
  `);

  await db.execute(sql`
    create table if not exists ${windowed} (
      id integer primary key,
      amount integer not null
    )
  `);

  await db.execute(sql`
    create table if not exists ${sales} (
      region text not null,
      product text not null,
      qty integer not null
    )
  `);
});

beforeEach(async () => {
  await db.execute(sql`delete from ${numbers}`);
  await db.execute(sql`delete from ${windowed}`);
  await db.execute(sql`delete from ${sales}`);
});

afterAll(() => {
  connection?.closeSync();
});

test('percentileCont and median return numbers', async () => {
  await db.insert(numbers).values([
    { id: 1, val: 10 },
    { id: 2, val: 20 },
    { id: 3, val: 30 },
    { id: 4, val: 40 },
    { id: 5, val: 50 },
  ]);

  const [row] = await db
    .select({
      p50: percentileCont(0.5, numbers.val),
      med: median(numbers.val),
    })
    .from(numbers);

  expect(row.p50).toBe(30);
  expect(row.med).toBe(30);
});

test('window helpers: rowNumber, denseRank, lag', async () => {
  await db.insert(windowed).values([
    { id: 1, amount: 5 },
    { id: 2, amount: 10 },
    { id: 3, amount: 10 },
    { id: 4, amount: 20 },
  ]);

  const rows = await db
    .select({
      id: windowed.id,
      rn: rowNumber({ orderBy: windowed.id }),
      dr: denseRank({ orderBy: windowed.amount }),
      prevAmount: lag<number>(windowed.amount, 1, sql`-1`, {
        orderBy: windowed.id,
      }),
    })
    .from(windowed)
    .orderBy(windowed.id);

  expect(rows.map((r) => r.rn)).toEqual([1, 2, 3, 4]);
  expect(rows.map((r) => r.dr)).toEqual([1, 2, 2, 3]);
  expect(rows.map((r) => r.prevAmount)).toEqual([-1, 5, 10, 10]);
});

test('olap builder injects any_value for non-aggregated selections', async () => {
  await db.insert(sales).values([
    { region: 'west', product: 'widget', qty: 2 },
    { region: 'west', product: 'gadget', qty: 3 },
    { region: 'east', product: 'widget', qty: 1 },
  ]);

  const rows = await olap(db)
    .from(sales)
    .groupBy([sales.region])
    .selectNonAggregates({ sampleProduct: sales.product }, { anyValue: true })
    .measures({
      totalQty: sumN(sales.qty),
      avgQty: avgN(sales.qty),
    })
    .orderBy(sales.region)
    .run();

  expect(rows).toHaveLength(2);

  const west = rows.find(
    (r: Record<string, unknown>) => r['olap_sales.region'] === 'west'
  );
  const east = rows.find(
    (r: Record<string, unknown>) => r['olap_sales.region'] === 'east'
  );

  expect(west?.totalQty).toBe(5);
  expect(east?.totalQty).toBe(1);
  expect(west?.sampleProduct).toBeDefined();
  expect(east?.sampleProduct).toBeDefined();
});

test('sumDistinctN deduplicates before summing', async () => {
  await db.insert(numbers).values([
    { id: 1, val: 10 },
    { id: 2, val: 10 },
    { id: 3, val: 20 },
    { id: 4, val: 20 },
    { id: 5, val: 30 },
  ]);

  const [row] = await db
    .select({
      regularSum: sumN(numbers.val),
      distinctSum: sumDistinctN(numbers.val),
    })
    .from(numbers);

  expect(row.regularSum).toBe(90); // 10 + 10 + 20 + 20 + 30
  expect(row.distinctSum).toBe(60); // 10 + 20 + 30
});

test('rank vs denseRank differ on ties', async () => {
  await db.insert(windowed).values([
    { id: 1, amount: 5 },
    { id: 2, amount: 10 },
    { id: 3, amount: 10 },
    { id: 4, amount: 20 },
  ]);

  const rows = await db
    .select({
      id: windowed.id,
      r: rank({ orderBy: windowed.amount }),
      dr: denseRank({ orderBy: windowed.amount }),
    })
    .from(windowed)
    .orderBy(windowed.id);

  // rank skips after ties: [1, 2, 2, 4]
  // denseRank does not skip: [1, 2, 2, 3]
  expect(rows.map((r) => r.r)).toEqual([1, 2, 2, 4]);
  expect(rows.map((r) => r.dr)).toEqual([1, 2, 2, 3]);
});

test('lead returns next row value', async () => {
  await db.insert(windowed).values([
    { id: 1, amount: 100 },
    { id: 2, amount: 200 },
    { id: 3, amount: 300 },
    { id: 4, amount: 400 },
  ]);

  const rows = await db
    .select({
      id: windowed.id,
      nextAmount: lead<number>(windowed.amount, 1, sql`-1`, {
        orderBy: windowed.id,
      }),
    })
    .from(windowed)
    .orderBy(windowed.id);

  expect(rows.map((r) => r.nextAmount)).toEqual([200, 300, 400, -1]);
});

test('lead with default value for last row', async () => {
  await db.insert(windowed).values([
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
  ]);

  const rows = await db
    .select({
      id: windowed.id,
      nextAmount: lead<number>(windowed.amount, 1, sql`999`, {
        orderBy: windowed.id,
      }),
    })
    .from(windowed)
    .orderBy(windowed.id);

  expect(rows[1]?.nextAmount).toBe(999);
});

test('window helpers without options emit an empty OVER clause', async () => {
  await db.insert(windowed).values([
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
  ]);

  const query = db
    .select({
      rn: rowNumber(),
      r: rank(),
      dr: denseRank(),
      prev: lag<number>(windowed.amount),
      next: lead<number>(windowed.amount),
    })
    .from(windowed);

  expect(query.toSQL().sql).toContain('row_number() over ()');
  const rows = await query;
  expect(rows).toHaveLength(2);
  expect(rows.map((r) => r.rn).sort()).toEqual([1, 2]);
  expect(rows.map((r) => r.r)).toEqual([1, 1]);
  expect(rows.map((r) => r.dr)).toEqual([1, 1]);
});

test('MotherDuck Lance helpers emit table functions with named parameters', () => {
  const dialect = new DuckDBDialect();

  const vector = dialect.sqlToQuery(
    lanceVectorSearch('documents', 'embedding', [0.1, 0.2], {
      k: 5,
      useIndex: false,
      nprobs: 12,
      refineFactor: 2,
      prefilter: true,
      explainVerbose: true,
    })
  );
  const fts = dialect.sqlToQuery(
    lanceFts('documents', 'body', 'duckdb', {
      k: 3,
      prefilter: false,
    })
  );
  const hybrid = dialect.sqlToQuery(
    lanceHybridSearch('documents', 'embedding', [0.1], 'body', 'duckdb', {
      k: 10,
      nprobs: 20,
      refineFactor: 4,
      prefilter: true,
      useIndex: true,
      alpha: 0.75,
      oversampleFactor: 8,
    })
  );

  expect(vector.sql).toContain(
    'lance_vector_search($1, $2, $3, k = $4, use_index = $5, nprobs = $6, refine_factor = $7, prefilter = $8, explain_verbose = $9)'
  );
  expect(vector.params).toEqual([
    'documents',
    'embedding',
    [0.1, 0.2],
    5,
    false,
    12,
    2,
    true,
    true,
  ]);
  expect(fts.sql).toContain('lance_fts($1, $2, $3, k = $4, prefilter = $5)');
  expect(fts.params).toEqual(['documents', 'body', 'duckdb', 3, false]);
  expect(hybrid.sql).toContain(
    'lance_hybrid_search($1, $2, $3, $4, $5, k = $6, nprobs = $7, refine_factor = $8, prefilter = $9, use_index = $10, alpha = $11, oversample_factor = $12)'
  );
  expect(hybrid.params).toEqual([
    'documents',
    'embedding',
    [0.1],
    'body',
    'duckdb',
    10,
    20,
    4,
    true,
    true,
    0.75,
    8,
  ]);
});

test('MotherDuck scan helpers emit md_run overrides and named parameters', () => {
  const dialect = new DuckDBDialect();

  const parquet = dialect.sqlToQuery(
    motherDuckReadParquet('s3://bucket/events/*.parquet', {
      mdRun: 'remote',
      named: {
        hive_partitioning: true,
        filename: false,
      },
    })
  );
  const csv = dialect.sqlToQuery(
    motherDuckReadCsvAuto('https://example.com/data.csv', {
      mdRun: 'local',
      named: {
        header: true,
      },
    })
  );
  const json = dialect.sqlToQuery(
    motherDuckReadJsonAuto(sql`read_json_source`, {
      mdRun: 'auto',
    })
  );
  const delta = dialect.sqlToQuery(
    motherDuckTableFunction('delta_scan', ['s3://bucket/delta'], {
      mdRun: 'remote',
    })
  );

  expect(parquet.sql).toContain(
    'read_parquet($1, hive_partitioning = $2, filename = $3, md_run = $4)'
  );
  expect(parquet.params).toEqual([
    's3://bucket/events/*.parquet',
    true,
    false,
    'remote',
  ]);
  expect(csv.sql).toContain('read_csv_auto($1, header = $2, md_run = $3)');
  expect(csv.params).toEqual(['https://example.com/data.csv', true, 'local']);
  expect(json.sql).toContain('read_json_auto(read_json_source, md_run = $1)');
  expect(json.params).toEqual(['auto']);
  expect(delta.sql).toContain('delta_scan($1, md_run = $2)');
  expect(delta.params).toEqual(['s3://bucket/delta', 'remote']);
});

test('MotherDuck scan helpers support remote extension metadata functions', () => {
  const dialect = new DuckDBDialect();

  const avro = dialect.sqlToQuery(
    motherDuckTableFunction('read_avro', ['s3://bucket/events.avro'], {
      mdRun: 'remote',
    })
  );
  const parquetMetadata = dialect.sqlToQuery(
    motherDuckTableFunction('parquet_metadata', ['s3://bucket/events.parquet'])
  );
  const spatial = dialect.sqlToQuery(
    motherDuckTableFunction('st_read', ['s3://bucket/map.gpkg'])
  );
  const icebergStats = dialect.sqlToQuery(
    motherDuckTableFunction('iceberg_column_stats', [
      's3://bucket/warehouse/table',
    ])
  );
  const duckLakeOptions = dialect.sqlToQuery(
    motherDuckTableFunction('ducklake_options', ['ducklake:md:metadata'])
  );

  expect(avro.sql).toContain('read_avro($1, md_run = $2)');
  expect(avro.params).toEqual(['s3://bucket/events.avro', 'remote']);
  expect(parquetMetadata.sql).toContain('parquet_metadata($1)');
  expect(parquetMetadata.params).toEqual(['s3://bucket/events.parquet']);
  expect(spatial.sql).toContain('st_read($1)');
  expect(spatial.params).toEqual(['s3://bucket/map.gpkg']);
  expect(icebergStats.sql).toContain('iceberg_column_stats($1)');
  expect(icebergStats.params).toEqual(['s3://bucket/warehouse/table']);
  expect(duckLakeOptions.sql).toContain('ducklake_options($1)');
  expect(duckLakeOptions.params).toEqual(['ducklake:md:metadata']);
});

test('MotherDuck scan helpers accept the DuckDB 2.0 overloads', () => {
  const dialect = new DuckDBDialect();

  const pageIndex = dialect.sqlToQuery(
    motherDuckTableFunction('parquet_page_index', ['s3://bucket/a.parquet'], {
      mdRun: 'remote',
    })
  );
  expect(pageIndex.sql).toBe('parquet_page_index($1, md_run = $2)');
  expect(pageIndex.params).toEqual(['s3://bucket/a.parquet', 'remote']);

  const scanPlan = dialect.sqlToQuery(
    motherDuckTableFunction('iceberg_scan_plan', ['my_catalog.main.events'], {
      named: { row_filter: 'id > 10', produce_sequence_number: true },
    })
  );
  expect(scanPlan.sql).toBe(
    'iceberg_scan_plan($1, row_filter = $2, produce_sequence_number = $3)'
  );
  expect(scanPlan.params).toEqual(['my_catalog.main.events', 'id > 10', true]);

  for (const name of [
    'read_single_parquet_file',
    'read_single_csv_file',
    'read_single_json_file',
    'read_single_avro_file',
    'iceberg_manifests',
    'iceberg_schemas',
    'iceberg_partition_specs',
    'iceberg_history',
    'iceberg_refs',
    'iceberg_files',
    'iceberg_partitions',
    'iceberg_table_properties',
    'set_iceberg_table_properties',
    'remove_iceberg_table_properties',
    'iceberg_schema_properties',
    'set_iceberg_schema_properties',
    'remove_iceberg_schema_properties',
    'iceberg_load_table_response',
  ] as const) {
    expect(dialect.sqlToQuery(motherDuckTableFunction(name, ['x'])).sql).toBe(
      `${name}($1)`
    );
  }
});

const duckDbMajor = Number(duckDbVersion().replace(/^v/, '').split('.')[0]);

test.skipIf(duckDbMajor < 2)(
  'parquet_page_index and read_single_parquet_file run on a DuckDB 2.0 client',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'drizzle-duckdb-pages-'));
    const file = join(dir, 'pages.parquet');
    try {
      await db.execute(
        sql`copy (select range as i from range(5)) to ${sql.raw(`'${file}'`)}`
      );
      const [count] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from ${motherDuckTableFunction(
          'read_single_parquet_file',
          [file]
        )}`
      );
      expect(count).toEqual({ n: 5 });
      // DuckDB writes no page index for a file this small, so the scan binds
      // and returns no rows.
      const pages = await db.execute(
        sql`select column_id, page_offset from ${motherDuckTableFunction(
          'parquet_page_index',
          [file]
        )}`
      );
      expect(pages).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('MotherDuck scan helpers reject unsafe named parameters', () => {
  expect(() =>
    motherDuckTableFunction('read_parquet', ['s3://bucket/file.parquet'], {
      named: {
        'header); drop table t; --': true,
      },
    }).getSQL()
  ).toThrow('Invalid MotherDuck table function parameter');
});

test('MotherDuck scan helpers reject invalid md_run modes', () => {
  expect(() =>
    motherDuckTableFunction('read_parquet', ['s3://bucket/file.parquet'], {
      mdRun: 'remote); drop table t; --' as 'remote',
    }).getSQL()
  ).toThrow('Invalid MotherDuck mdRun mode');
});

test('Avro accepts a list of files as one parameter and rejects conflicting options', () => {
  const paths = ['s3://bucket/one.avro', "s3://bucket/two's.avro"] as const;
  const query = new DuckDBDialect().sqlToQuery(
    motherDuckReadAvro(paths, {
      named: { filename: true },
      mdRun: 'remote',
    })
  );
  expect(query.sql).toBe('read_avro($1, filename = $2, md_run = $3)');
  expect(query.params).toEqual([paths, true, 'remote']);
  expect(() =>
    motherDuckReadAvro(paths, {
      named: { MD_RUN: 'local' },
      mdRun: 'remote',
    })
  ).toThrow(/duplicate.*MD_RUN/i);
  expect(() =>
    motherDuckReadAvro(paths, {
      named: { filename: true, FILENAME: false },
    })
  ).toThrow(/duplicate.*filename/i);
  expect(() =>
    motherDuckTableFunction('ducklake_table_changes', [], {
      mdRun: 'remote',
    })
  ).toThrow(/does not accept md_run/);
});

test('OlapBuilder throws when from() not called', () => {
  expect(() =>
    olap(db)
      .groupBy([numbers.id])
      .measures({ total: sumN(numbers.val) })
      .build()
  ).toThrow('olap: .from() is required');
});

test('OlapBuilder throws when groupBy() not called', () => {
  expect(() =>
    olap(db)
      .from(numbers)
      .measures({ total: sumN(numbers.val) })
      .build()
  ).toThrow('olap: .groupBy() is required');
});

test('OlapBuilder throws when measures() not called', () => {
  expect(() => olap(db).from(numbers).groupBy([numbers.id]).build()).toThrow(
    'olap: .measures() is required'
  );
});

test('OlapBuilder rejects measures and non-aggregates that reuse a field name', () => {
  expect(() =>
    olap(db)
      .from(sales)
      .groupBy([sql`${sales.region}`.as('region')])
      .measures({ region: sumN(sales.qty) })
      .build()
  ).toThrow('olap: measure "region" has the same name as group key "region"');

  expect(() =>
    olap(db)
      .from(sales)
      .groupBy([sales.region])
      .selectNonAggregates({ 'olap_sales.region': sales.product })
      .measures({ total: sumN(sales.qty) })
      .build()
  ).toThrow(
    'olap: non-aggregate "olap_sales.region" has the same name as group key "olap_sales.region"'
  );
});

test('percentileCont interpolates DECIMAL columns and keeps timestamps', async () => {
  const prices = pgTable('olap_prices', {
    price: numeric('price', { precision: 18, scale: 2 }).notNull(),
    seenAt: timestamp('seen_at').notNull(),
  });
  await db.execute(sql`
    create or replace table ${prices} (price decimal(18, 2) not null, seen_at timestamp not null)
  `);
  await db.execute(sql`
    insert into ${prices} values (1.10, '2024-01-01'), (2.25, '2024-01-03')
  `);

  const [row] = await db
    .select({
      med: median(prices.price),
      p25: percentileCont(0.25, prices.price),
      seen: median(prices.seenAt),
    })
    .from(prices);

  // DuckDB alone keeps DECIMAL(18,2) and returns 1.67.
  expect(row.med).toBe(1.675);
  expect(row.p25).toBeCloseTo(1.3875);
  expect(row.seen).toBe(Date.UTC(2024, 0, 2));
});

test('anyValue decodes like the column it wraps', async () => {
  const picks = pgTable('olap_picks', {
    grp: integer('grp').notNull(),
    price: numeric('price', { precision: 38, scale: 2 }).notNull(),
    seenAt: timestamp('seen_at', { mode: 'string' }).notNull(),
  });
  await db.execute(sql`
    create or replace table ${picks} (grp integer not null, price decimal(38, 2) not null, seen_at timestamp not null)
  `);
  await db.execute(sql`
    insert into ${picks} values (1, 12345678901234567890.12, '2024-01-02 03:04:05')
  `);

  const [row] = await db
    .select({
      price: anyValue(picks.price),
      seenAt: anyValue(picks.seenAt),
      doubled: anyValue(
        sql<number>`${picks.grp} * 2`.mapWith(Number).as('ignored')
      ),
    })
    .from(picks)
    .groupBy(picks.grp);

  expect(row).toEqual({
    price: '12345678901234567890.12',
    seenAt: '2024-01-02 03:04:05.000',
    doubled: 2,
  });
});

test('named group keys set the result keys and type the rows', async () => {
  await db.insert(sales).values([
    { region: 'west', product: 'widget', qty: 2 },
    { region: 'west', product: 'gadget', qty: 3 },
    { region: 'east', product: 'widget', qty: 1 },
  ]);

  const rows = await olap(db)
    .from(sales)
    .groupBy({ region: sales.region })
    .selectNonAggregates({ sample: sales.product }, { anyValue: true })
    .measures({ units: sumN(sales.qty), sales: countN() })
    .orderBy(sales.region)
    .run();

  expectTypeOf(rows).toEqualTypeOf<
    { region: string; sample: string; units: number; sales: number }[]
  >();
  expect(rows).toEqual([
    { region: 'east', sample: 'widget', units: 1, sales: 1 },
    { region: 'west', sample: expect.any(String), units: 5, sales: 2 },
  ]);
  expectTypeOf(anyValue(sales.qty)).toEqualTypeOf<SQL<number>>();
});

test('groupBy({}) is rejected like a missing groupBy()', () => {
  expect(() =>
    olap(db)
      .from(sales)
      .groupBy({})
      .measures({ units: sumN(sales.qty) })
      .build()
  ).toThrow('olap: .groupBy() is required');
});
