---
layout: default
title: NYC Taxi (MotherDuck)
parent: Examples
nav_order: 2
---

# NYC Taxi (MotherDuck) Example

This example demonstrates Drizzle DuckDB with MotherDuck cloud database, querying NYC taxi sample data.

**Source**: [example/motherduck-nyc-taxi.ts](https://github.com/leonardovida/drizzle-duckdb/blob/main/example/motherduck-nyc-taxi.ts)

## Features Demonstrated

- Connecting to MotherDuck cloud database
- Type-safe schema definitions
- Aggregations with GROUP BY
- Common Table Expressions (CTEs)
- DuckDB date/time functions
- Percentile calculations
- Parallel queries on a connection pool

## Prerequisites

1. [Create a MotherDuck account](https://motherduck.com/)
2. Get your authentication token from the MotherDuck UI
3. Set the environment variable:
   ```bash
   export MOTHERDUCK_TOKEN=your_token_here
   ```

## Connecting to MotherDuck

Use the async `drizzle()` entrypoint for automatic pooling (default pool size: 4). This avoids serializing concurrent requests when hitting MotherDuck from an API or script. The example uses the `standard` preset (6 connections).

```typescript
import { drizzle } from '@duckdbfan/drizzle-duckdb';

const motherDuckToken = process.env.MOTHERDUCK_TOKEN;
if (!motherDuckToken) {
  throw new Error('MOTHERDUCK_TOKEN is required');
}

// Auto-pooling connection
const db = await drizzle({
  connection: {
    path: 'md:',
    options: { motherduck_token: motherDuckToken },
  },
  pool: 'standard', // optional preset: pulse(4), standard(6), jumbo(8), mega(12), giga(16)
});
```

The `pool` option also accepts `{ size, acquireTimeout, maxWaitingRequests, maxLifetimeMs, idleTimeoutMs }`. Build the pool manually when you need a `setup` hook or want to share the pool:

```typescript
import { DuckDBInstance } from '@duckdb/node-api';
import { createDuckDBConnectionPool, drizzle } from '@duckdbfan/drizzle-duckdb';

const instance = await DuckDBInstance.create('md:', {
  motherduck_token: motherDuckToken,
});
const pool = createDuckDBConnectionPool(instance, {
  size: 6,
  acquireTimeout: 15_000,
  maxWaitingRequests: 150,
  maxLifetimeMs: 10 * 60_000,
  idleTimeoutMs: 60_000,
});
const db = drizzle(pool);
```

## Choosing a sample

The example uses `sample_data.nyc.taxi` when available. Otherwise it reads the [NYC Taxi and Limousine Commission](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page) yellow taxi Parquet file for November 2020 through MotherDuck. This requires access to the public file and leaves your database attachments unchanged.

```typescript
import { sql } from 'drizzle-orm';
import { motherDuckReadParquet } from '@duckdbfan/drizzle-duckdb';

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
const taxiSample = db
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
```

Each query limits its own scan, so the exact sample can vary between queries.

## Type-Safe Queries

Query using Drizzle's type-safe query builder:

```typescript
// Sample trips with type inference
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

// TypeScript knows the shape of `trips`
trips.forEach((t) => {
  console.log(`${t.passengerCount} passengers, $${t.totalAmount?.toFixed(2)}`);
});
```

## Aggregations with GROUP BY

Calculate statistics by passenger count:

```typescript
const tipByPassengers = await db
  .select({
    passengers: taxiSample.passengerCount,
    avgFare: sql<number>`avg(${taxiSample.totalAmount})`,
    avgTip: sql<number>`avg(${taxiSample.tipAmount})`,
    tripCount: sql<number>`count(*)`.mapWith(Number),
  })
  .from(taxiSample)
  .groupBy(taxiSample.passengerCount)
  .orderBy(sql`avg(${taxiSample.tipAmount}) desc`)
  .limit(10);
```

## CTEs for Complex Analysis

Categorize trip distances using a CTE:

```typescript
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
```

## Date/Time Functions

Analyze trips by hour of day:

```typescript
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
```

## Percentile Calculations

Calculate summary statistics including median:

```typescript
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

const stats = summary[0];
console.log(`Median fare: $${Number(stats.median_fare).toFixed(2)}`);
```

## Parallel Queries

`Promise.all` spreads the three queries across pooled connections. They all use the same subquery definition.

```typescript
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
```

## Cleanup

If you used the async `drizzle()` connection-string form, call `db.close()` to clean up the pool and instance. For manual pools and connections, close them directly.

```typescript
await db.close();
```

## Running the Example

```bash
# Set your MotherDuck token
export MOTHERDUCK_TOKEN=your_token_here

# Run the example
bun run example/motherduck-nyc-taxi.ts
```

## Expected Output

```
Connecting to MotherDuck with connection pooling...

Connected to MotherDuck with connection pool!

============================================================
NYC TAXI DATA ANALYSIS
============================================================

1. Sample of taxi trips (using Drizzle query builder):
┌──────────────────────────────┬────────────┬──────────┬─────────┬─────────┐
│ pickupTime                   │ passengers │ distance │ total   │ tip     │
├──────────────────────────────┼────────────┼──────────┼─────────┼─────────┤
│ 2024-01-15T10:30:00.000Z     │ 2          │ 3.50 mi  │ $18.50  │ $3.70   │
└──────────────────────────────┴────────────┴──────────┴─────────┴─────────┘

2. Average fare and tip by passenger count:
...

5. Overall summary statistics:
  Total trips:     100,000
  Total revenue:   $1,523,456.78
  Average fare:    $15.23
  Median fare:     $12.50
  Average tip:     $2.45
  Average distance: 2.87 miles
  Max fare:        $245.00
```

## Key Takeaways

1. **MotherDuck Connection**: Use `md:` prefix with authentication token
2. Use the sample share or a public Parquet file.
3. Reuse typed subqueries across pooled connections.
4. **Type Safety**: Schema definitions provide TypeScript inference
5. **DuckDB Functions**: Raw SQL gives access to DuckDB's analytical functions

## See Also

- [MotherDuck Integration]({{ '/integrations/motherduck' | relative_url }}): full MotherDuck guide
- [Queries]({{ '/core/queries' | relative_url }}): query patterns
- [Configuration]({{ '/reference/configuration' | relative_url }}): connection options
