/**
 * NYC Taxi Data Example - MotherDuck
 *
 * This example demonstrates @duckdbfan/drizzle-duckdb with MotherDuck cloud database,
 * querying NYC taxi data from the sample share or the public NYC TLC file.
 *
 * Features demonstrated:
 * - Connecting to MotherDuck cloud database with connection pooling
 * - Drizzle query builder with type-safe schema
 * - Aggregations and groupBy operations
 * - Raw SQL execution with CTEs
 * - Window functions and date operations
 * - Parallel queries using connection pool
 *
 * Prerequisites:
 * - Set MOTHERDUCK_TOKEN environment variable with your MotherDuck token
 *
 * Run with:
 *   MOTHERDUCK_TOKEN=your_token bun run example/motherduck-nyc-taxi.ts
 */

import {
  drizzle,
  motherDuckReadParquet,
  type DuckDBDatabase,
} from '../src/index.ts';
import { sql } from 'drizzle-orm';

// Some workspaces don't attach sample_data. Use the same month's public
// yellow taxi file in that case, without changing the workspace's attachments.
export async function taxiSampleQuery(db: DuckDBDatabase) {
  const [sample] = await db.execute(sql`
    select 1 from information_schema.tables
    where table_catalog = 'sample_data' and table_schema = 'nyc' and table_name = 'taxi'
    limit 1
  `);
  const source = sample
    ? sql`sample_data.nyc.taxi`
    : motherDuckReadParquet(
        'https://d37ci6vzurychx.cloudfront.net/trip-data/yellow_tripdata_2020-11.parquet',
        { mdRun: 'remote' }
      );
  // A subquery works on every pooled connection. A temporary view would
  // only be available to the connection that created it.
  return db
    .select({
      pickupTime: sql<Date>`tpep_pickup_datetime::timestamp`.as(
        'tpep_pickup_datetime'
      ),
      passengerCount: sql<number | null>`passenger_count::integer`.as(
        'passenger_count'
      ),
      tripDistance: sql<number>`trip_distance::double`.as('trip_distance'),
      totalAmount: sql<number>`total_amount::double`.as('total_amount'),
      tipAmount: sql<number>`tip_amount::double`.as('tip_amount'),
    })
    .from(source)
    .limit(100_000)
    .as('taxi_sample');
}

async function main() {
  const motherDuckToken = process.env.MOTHERDUCK_TOKEN;
  if (!motherDuckToken) {
    console.error('MOTHERDUCK_TOKEN environment variable is required');
    console.error(
      'Usage: MOTHERDUCK_TOKEN=your_token bun run example/motherduck-nyc-taxi.ts'
    );
    process.exit(1);
  }

  console.log('Connecting to MotherDuck with connection pooling...\n');

  // Connect to MotherDuck using the connection string API with automatic pooling
  // The 'standard' pool preset is optimized for MotherDuck's Standard instance type
  const db = await drizzle({
    connection: {
      path: 'md:',
      options: { motherduck_token: motherDuckToken },
    },
    pool: 'standard', // Use 'standard' preset (6 connections) for MotherDuck
  });

  try {
    console.log('Connected to MotherDuck with connection pool!\n');
    console.log('='.repeat(60));
    console.log('NYC TAXI DATA ANALYSIS');
    console.log('='.repeat(60));

    const taxiSample = await taxiSampleQuery(db);

    // 1. Basic sample of trips using Drizzle query builder
    console.log('1. Sample of taxi trips (using Drizzle query builder):');
    const trips = await db
      .select({
        pickupTime: taxiSample.pickupTime,
        passengerCount: taxiSample.passengerCount,
        tripDistance: taxiSample.tripDistance,
        totalAmount: taxiSample.totalAmount,
        tipAmount: taxiSample.tipAmount,
      })
      .from(taxiSample)
      .limit(5);

    console.table(
      trips.map((t) => ({
        pickupTime: t.pickupTime?.toISOString(),
        passengers: t.passengerCount,
        distance: t.tripDistance?.toFixed(2) + ' mi',
        total: '$' + t.totalAmount?.toFixed(2),
        tip: '$' + t.tipAmount?.toFixed(2),
      }))
    );

    // 2. Average tip by passenger count using Drizzle
    console.log('\n2. Average fare and tip by passenger count:');
    const tipByPassengers = await db
      .select({
        passengers: taxiSample.passengerCount,
        avgFare: sql<number>`avg(${taxiSample.totalAmount})`,
        avgTip: sql<number>`avg(${taxiSample.tipAmount})`,
        tripCount: sql<bigint>`count(*)`,
      })
      .from(taxiSample)
      .groupBy(taxiSample.passengerCount)
      .orderBy(sql`avg(${taxiSample.tipAmount}) desc`)
      .limit(10);

    console.table(
      tipByPassengers.map((row) => ({
        passengers: row.passengers,
        avgFare: '$' + Number(row.avgFare).toFixed(2),
        avgTip: '$' + Number(row.avgTip).toFixed(2),
        tripCount: Number(row.tripCount).toLocaleString(),
      }))
    );

    // 3. Trip distance distribution using CTEs
    console.log('\n3. Trip distance distribution:');
    const distanceDistribution = await db.execute(sql`
      WITH categorized AS (
        SELECT
          CASE
            WHEN trip_distance < 1 THEN '< 1 mile'
            WHEN trip_distance < 3 THEN '1-3 miles'
            WHEN trip_distance < 5 THEN '3-5 miles'
            WHEN trip_distance < 10 THEN '5-10 miles'
            ELSE '10+ miles'
          END as distance_range,
          CASE
            WHEN trip_distance < 1 THEN 1
            WHEN trip_distance < 3 THEN 2
            WHEN trip_distance < 5 THEN 3
            WHEN trip_distance < 10 THEN 4
            ELSE 5
          END as sort_order,
          total_amount,
          tip_amount
        FROM ${taxiSample}
      )
      SELECT
        distance_range,
        COUNT(*) as trip_count,
        AVG(total_amount) as avg_fare,
        AVG(tip_amount) as avg_tip
      FROM categorized
      GROUP BY distance_range, sort_order
      ORDER BY sort_order
    `);

    console.table(
      distanceDistribution.map((row) => ({
        range: row.distance_range,
        trips: Number(row.trip_count).toLocaleString(),
        avgFare: '$' + Number(row.avg_fare).toFixed(2),
        avgTip: '$' + Number(row.avg_tip).toFixed(2),
      }))
    );

    // 4. Hourly trip patterns using DuckDB date functions
    console.log('\n4. Trips by hour of day:');
    const hourlyPattern = await db.execute(sql`
      SELECT
        date_part('hour', tpep_pickup_datetime) as hour,
        COUNT(*) as trip_count,
        AVG(trip_distance) as avg_distance,
        AVG(total_amount) as avg_fare
      FROM ${taxiSample}
      GROUP BY 1
      ORDER BY 1
    `);

    console.table(
      hourlyPattern.map((row) => ({
        hour: String(Number(row.hour)).padStart(2, '0') + ':00',
        trips: Number(row.trip_count).toLocaleString(),
        avgDistance: Number(row.avg_distance).toFixed(2) + ' mi',
        avgFare: '$' + Number(row.avg_fare).toFixed(2),
      }))
    );

    // 5. Summary statistics with percentiles
    console.log('\n5. Overall summary statistics:');
    const summary = await db.execute(sql`
      SELECT
        COUNT(*) as total_trips,
        SUM(total_amount) as total_revenue,
        AVG(total_amount) as avg_fare,
        AVG(tip_amount) as avg_tip,
        AVG(trip_distance) as avg_distance,
        MAX(total_amount) as max_fare,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY total_amount) as median_fare
      FROM ${taxiSample}
    `);

    const stats = summary[0]!;
    console.log(
      `  Total trips:     ${Number(stats.total_trips).toLocaleString()}`
    );
    console.log(
      `  Total revenue:   $${Number(stats.total_revenue).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    );
    console.log(`  Average fare:    $${Number(stats.avg_fare).toFixed(2)}`);
    console.log(`  Median fare:     $${Number(stats.median_fare).toFixed(2)}`);
    console.log(`  Average tip:     $${Number(stats.avg_tip).toFixed(2)}`);
    console.log(
      `  Average distance: ${Number(stats.avg_distance).toFixed(2)} miles`
    );
    console.log(`  Max fare:        $${Number(stats.max_fare).toFixed(2)}`);

    // 6. Demonstrate parallel queries with connection pool
    console.log('\n6. Running parallel queries:');
    const parallelStart = performance.now();
    const [hourly, distance, passengers] = await Promise.all([
      db.execute(sql`
        SELECT date_part('hour', tpep_pickup_datetime) as hour, COUNT(*) as trips
        FROM ${taxiSample} GROUP BY 1 ORDER BY 1 LIMIT 5
      `),
      db.execute(sql`
        SELECT CASE WHEN trip_distance < 5 THEN 'short' ELSE 'long' END as type, COUNT(*) as trips
        FROM ${taxiSample} GROUP BY 1
      `),
      db.execute(sql`
        SELECT passenger_count, AVG(total_amount) as avg_fare
        FROM ${taxiSample} GROUP BY 1 ORDER BY 1 LIMIT 5
      `),
    ]);
    const parallelTime = performance.now() - parallelStart;

    console.log(
      `  Executed 3 queries in parallel: ${parallelTime.toFixed(0)}ms`
    );
    console.log(`  Hourly results: ${hourly.length} rows`);
    console.log(`  Distance results: ${distance.length} rows`);
    console.log(`  Passenger results: ${passengers.length} rows`);

    console.log('\n' + '='.repeat(60));
    console.log('NYC Taxi analysis completed successfully!');
    console.log('='.repeat(60));
  } finally {
    // Close the database connection pool
    await db.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
