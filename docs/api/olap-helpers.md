---
layout: default
title: OLAP Helpers
parent: API Reference
nav_order: 7
---

# OLAP Helpers

Utilities to keep aggregates and window logic inside DuckDB while returning JS-friendly types.

## Numeric aggregates as numbers

Drizzle's `sum()` and `avg()` return strings. A raw ``sql`count(*)` `` or integer ``sql`sum(...)` `` returns a `bigint`, because DuckDB computes it as `BIGINT` or `HUGEINT`. The numeric helpers map the result to a JavaScript `number` when that's acceptable:

```typescript
import { sumN, avgN, countN, sumDistinctN } from '@duckdbfan/drizzle-duckdb';

await db
  .select({
    total: sumN(orders.total),
    average: avgN(orders.total),
    ordersCount: countN(),
    distinctTotal: sumDistinctN(orders.total),
  })
  .from(orders);
```

Without rows, or when every value is `NULL`, `sumN()`, `avgN()` and `sumDistinctN()` return `null` at runtime, as SQL does, although their type is `number`. Use ``sql<number>`coalesce(${sumN(orders.total)}, 0)`.mapWith(Number)`` when a query can match no rows.

## Percentiles and median

```typescript
import { percentileCont, median } from '@duckdbfan/drizzle-duckdb';

await db
  .select({
    p90: percentileCont(0.9, orders.total),
    med: median(orders.total),
  })
  .from(orders);
```

DuckDB keeps a DECIMAL input's scale in `percentile_cont`, so the median of `1.10` and `2.25` would be `1.67`. When the argument is a DECIMAL or NUMERIC column, the helpers read it as `DOUBLE` and return `1.675`, as Postgres does. Other inputs pass through unchanged, so TIMESTAMP and DATE columns still work. Cast a DECIMAL SQL expression yourself, as in ``percentileCont(0.9, sql`(${orders.total} * 1.2)::DOUBLE`)``.

## Window functions

```typescript
import {
  rowNumber,
  rank,
  denseRank,
  lag,
  lead,
} from '@duckdbfan/drizzle-duckdb';

await db
  .select({
    id: orders.id,
    rn: rowNumber({ orderBy: orders.createdAt }),
    prevTotal: lag<number>(orders.total, 1, sql`0`, {
      orderBy: orders.createdAt,
    }),
  })
  .from(orders)
  .orderBy(orders.createdAt);
```

The options take `partitionBy` and `orderBy`, each a column or SQL expression or an array of them. Without options the helpers emit an empty window, for example `row_number() over ()`.

## any_value for non-aggregated selections

```typescript
import { anyValue, sumN } from '@duckdbfan/drizzle-duckdb';

await db
  .select({
    region: orders.region,
    sampleCustomer: anyValue(orders.customerId),
    revenue: sumN(orders.total),
  })
  .from(orders)
  .groupBy(orders.region);
```

`anyValue()` decodes its result the way its argument decodes. A column keeps its mode, so `anyValue()` of a `numeric()` column returns the exact string and `anyValue()` of a string-mode timestamp returns a string. An aliased field can be passed. Its alias is left out of the SQL, and the selection key names the result.

## Read Parquet, CSV, JSON and Avro files

`readParquet()`, `readCsv()`, `readJson()` and `readAvro()` return a table source for a `sql` template. They work on local DuckDB and on MotherDuck:

```typescript
import { readCsv, readParquet } from '@duckdbfan/drizzle-duckdb';

const events = await db.execute(sql`
  select * from ${readParquet('./events/*.parquet')}
`);

const prices = await db.execute(sql`
  select * from ${readCsv('./prices.csv', { named: { delim: ';' } })}
`);
```

Pass a path, a glob or a list of paths. Paths and the values in `named` are sent as parameters. Option names are DuckDB's own, such as `union_by_name` for Parquet. To place a scan locally or remotely on MotherDuck, see [scan execution overrides](#motherduck-scan-execution-overrides).

The functions are also exported as `motherDuckReadParquet`, `motherDuckReadCsvAuto`, `motherDuckReadJsonAuto` and `motherDuckReadAvro`.

## MotherDuck Lance search

MotherDuck exposes Lance table functions for vector, full-text, and hybrid search. The helpers parameterize positional arguments and expose the remote-only named options added by MotherDuck:

```typescript
import {
  lanceVectorSearch,
  lanceFts,
  lanceHybridSearch,
} from '@duckdbfan/drizzle-duckdb';

await db.execute(sql`
  select *
  from ${lanceVectorSearch('documents', 'embedding', [0.1, 0.2, 0.3], {
    k: 10,
    useIndex: true,
    nprobs: 20,
    refineFactor: 4,
    prefilter: true,
  })}
`);

await db.execute(sql`
  select *
  from ${lanceFts('documents', 'body', 'duckdb', {
    k: 10,
    prefilter: true,
  })}
`);

await db.execute(sql`
  select *
  from ${lanceHybridSearch(
    'documents',
    'embedding',
    [0.1, 0.2, 0.3],
    'body',
    'duckdb',
    {
      k: 10,
      alpha: 0.7,
      oversampleFactor: 8,
      useIndex: true,
    }
  )}
`);
```

## MotherDuck scan execution overrides

MotherDuck supports `md_run` on file scan functions so you can force supported scans to execute locally, remotely, or leave the optimizer on automatic placement. Use the whitelisted helper when you want Drizzle to parameterize paths and option values:

```typescript
import { motherDuckReadParquet } from '@duckdbfan/drizzle-duckdb';

await db.execute(sql`
  select *
  from ${motherDuckReadParquet('s3://bucket/events/*.parquet', {
    mdRun: 'remote',
    named: {
      hive_partitioning: true,
      filename: false,
    },
  })}
`);
```

`motherDuckReadAvro(path, options)` accepts one path or a list of paths. For example, `motherDuckReadAvro(['s3://bucket/a.avro', 's3://bucket/b.avro'], { mdRun: 'remote' })` binds both files as one argument to `read_avro`. Parameter names are case insensitive. Passing the same parameter twice, including `mdRun` together with `named.md_run`, throws before execution.

For other supported scan functions, use `motherDuckTableFunction`:

```typescript
import { motherDuckTableFunction } from '@duckdbfan/drizzle-duckdb';

await db.execute(sql`
  select *
  from ${motherDuckTableFunction('delta_scan', ['s3://bucket/delta'], {
    mdRun: 'remote',
  })}
`);
```

With a DuckDB 2.0.1 client, MotherDuck also overloads `parquet_page_index`,
`read_single_parquet_file`, `read_single_csv_file`, `read_single_json_file`,
`read_single_avro_file` and the Iceberg metadata functions `iceberg_manifests`,
`iceberg_schemas`, `iceberg_partition_specs`, `iceberg_history`,
`iceberg_refs`, `iceberg_files`, `iceberg_partitions` and `iceberg_scan_plan`.
The Iceberg functions take a table of a MotherDuck-attached Iceberg catalog.
`iceberg_scan_plan` accepts `row_filter` and `produce_sequence_number`:

```typescript
const plan = await db.execute(sql`
  select *
  from ${motherDuckTableFunction('iceberg_scan_plan', ['lake.main.events'], {
    named: { row_filter: 'id > 100' },
    mdRun: 'remote',
  })}
`);
```

The Iceberg table and schema property functions (`iceberg_table_properties`,
`set_iceberg_table_properties`, `remove_iceberg_table_properties`, the matching
`*_schema_properties` functions and `iceberg_load_table_response`) are allowed
as well.

`ducklake_table_changes` returns the rows inserted, deleted and updated in a
DuckLake table between two snapshots. Each row carries `snapshot_id`,
`rowid`, `change_type` (`insert`, `delete`, `update_preimage` or
`update_postimage`) and the table's columns. It is a DuckLake macro, so it does
not accept `mdRun`:

```typescript
const changes = await db.execute(sql`
  select snapshot_id, change_type, id
  from ${motherDuckTableFunction('ducklake_table_changes', [
    'my_lake',
    'main',
    'events',
    startSnapshot,
    endSnapshot,
  ])}
`);
```

## MotherDuck metadata table functions

Use `mdAccessTokens()` and the Dives helpers when querying the matching
MotherDuck table functions through Drizzle SQL templates:

```typescript
import {
  mdAccessTokens,
  mdCreateDive,
  mdGetDive,
  mdListDives,
  mdListDiveVersions,
} from '@duckdbfan/drizzle-duckdb';

const tokens = await db.execute(sql`
  select token_name, token_type, created_ts, expire_at
  from ${mdAccessTokens()}
  order by token_name
`);

const activeTokens = await db.execute(sql`
  select token_name, token_type
  from ${mdAccessTokens({ activeOnly: true })}
`);

const divesWithResources = await db.execute(sql`
  select id, title, owner_name, updated_at, required_resources
  from ${mdListDives({ limit: 25, includeOrgShares: true })}
  where len(required_resources) > 0
`);

const [dive] = await db.execute(sql`
  select id, title, current_version
  from ${mdCreateDive({
    title: 'Revenue Trends',
    content: 'export default function Dive() { return null }',
    description: 'Monthly revenue dashboard',
  })}
`);

const [diveContent] = await db.execute(sql`
  select title, content
  from ${mdGetDive(String(dive.id))}
`);

const versions = await db.execute(sql`
  select version, description, created_at
  from ${mdListDiveVersions(String(dive.id), { limit: 5 })}
`);
```

`mdAccessTokens({ activeOnly: true })` filters out rows whose `expire_at` is in
the past. `mdListDives()` lists the Dives you own and accepts pagination.
Pass `includeOrgShares: true` to also list Dives that other users shared with
you. The Dives helper family covers listing, reading,
creating, updating metadata or content, deleting, listing versions, and reading
a specific version. `mdUpdateDiveStatus({ id, status, version })` sets a
Dive's governance status to `draft`, `ready`, `endorsed` or `archived`, and
summary rows from `mdListDives()` and `mdGetDive()` carry `status`,
`status_changed_at`, `status_set_by` and `status_applies_to_version`.
`mdCreateDive()` and `mdUpdateDiveContent()` accept `requiredResources` as a
list of `{ url, alias }` objects for the shares or databases a Dive reads. An
empty list is sent as a typed empty list. `mdListDives()`, `mdListDiveVersions()`, and
`mdGetDiveVersion()` include `required_resources` on supported MotherDuck
deployments. The column is a list of structs with `name`, `alias`, `url`, `id`,
and `resource_type` fields.

### Dive grants

New Dives are private to their owner. Grant read access with
`GRANT READ ON DIVE '<id>' TO USER <name>, ROLE <name>, ORGANIZATION` and
remove it with `REVOKE READ ON DIVE '<id>' FROM ...`. Read access opens the
Dive. It does not grant access to the databases the Dive reads or run access
on its Flights.

```typescript
import { mdListDiveGrantees } from '@duckdbfan/drizzle-duckdb';

const grantees = await db.execute(sql`
  select grantee_name, grantee_type, privilege
  from ${mdListDiveGrantees(diveId)}
`);
```

`mdListDiveGrantees(diveId)` calls `md_list_dive_grantees`, the table function
behind `SHOW GRANTS ON DIVE`, and casts the ID to `UUID`. Rows match
`MotherDuckDiveGranteeRow`: `grantee_name`, `grantee_type` (`user`, `role` or
`organization`) and `privilege` (`read`). `grantee_name` is `NULL` when the
caller may read the Dive but not manage its grants.

## MotherDuck Guide table functions

Find Guides that refer to a database, schema, table, column, view or macro. A topic filter includes subtopics.

```typescript
import {
  mdGetGuide,
  mdListGuideGrantees,
  mdListGuides,
  mdListGuideVersions,
  type MotherDuckGuideSummaryRow,
} from '@duckdbfan/drizzle-duckdb';

const [guide] = await db.execute<MotherDuckGuideSummaryRow>(sql`
  select * from ${mdListGuides({
    topic: 'sales',
    reference: {
      type: 'catalog',
      url: 'md:sales',
      schema: 'main',
      table: 'orders',
    },
    limit: 10,
  })}
  order by updated_at desc
`);
if (guide) {
  const [detail] = await db.execute(sql`select * from ${mdGetGuide(guide.id)}`);
  const versions = await db.execute(
    sql`select * from ${mdListGuideVersions(guide.id)}`
  );
  const grants = await db.execute(
    sql`select * from ${mdListGuideGrantees(guide.id)}`
  );
}
```

For a Dive, Flight or Guide reference, pass `{ type: 'dive', uuid: diveId }`, changing the type to `'flight'` or `'guide'` as needed. Both list helpers accept `limit` and `offset`.

`mdGetGuide(id, version?)` returns the content and references for the requested version, defaulting to the latest. In `MotherDuckGuideDetailRow`, `version` identifies that content and `current_version` identifies the latest version. History rows use `MotherDuckGuideVersionRow`.

The summary's `access` field alone cannot tell you which users and roles can read the Guide. `mdListGuideGrantees(id)` returns `MotherDuckGuideGranteeRow` rows with `grantee_name`, `grantee_type` and `privilege`, like [SHOW GRANTS ON GUIDE](https://motherduck.com/docs/key-tasks/guides/#choose-who-can-open-a-guide).

## MotherDuck Flight table functions

Use the Flight helper functions when creating, listing, updating, running, or
inspecting MotherDuck Flights through Drizzle SQL templates:

```typescript
import {
  mdAccessTokens,
  mdCreateFlight,
  mdGetFlightLogs,
  mdGetFlightRun,
  mdListFlightRuns,
  mdListFlights,
} from '@duckdbfan/drizzle-duckdb';

const flights = await db.execute(sql`
  select flight_id, flight_name, current_version
  from ${mdListFlights({ limit: 25 })}
`);

const activeTokens = await db.execute(sql`
  select token_name, token_type
  from ${mdAccessTokens({ activeOnly: true })}
`);

const [flight] = await db.execute(sql`
  select flight_id, status
  from ${mdCreateFlight({
    name: 'daily-refresh',
    accessTokenName: 'pipeline_token',
    sourceCode: 'print("hello")',
    scheduleCron: '0 0 * * *',
    maxRuntimeSec: 1_800,
  })}
`);

const runs = await db.execute(sql`
  select run_number, status, created_at
  from ${mdListFlightRuns(String(flight.flight_id))}
`);

const [run] = await db.execute(sql`
  select run_number, status, created_at, ended_at
  from ${mdGetFlightRun(String(flight.flight_id), 1)}
`);

const latestLogs = await db.execute(sql`
  select line_number, reported_at, line
  from ${mdGetFlightLogs(String(flight.flight_id), 1, {
    limit: 100,
    order: 'desc',
  })}
`);
```

Version 3.0 removed the older Job helpers, such as `mdJobs()` and
`mdCreateJob()`, and the earlier `mdFlights()`, `mdFlightRuns()`,
`mdFlightLogs()` and `mdFlightVersions()` aliases. See
[Upgrading to v3]({{ '/reference/upgrading-to-v3' | relative_url }}) for the
verb-style Flight helper that replaces each one.
`mdGetFlightRun()` fetches one run by Flight ID and run number. Run rows from
`mdRunFlight()`, `mdListFlightRuns()` and `mdGetFlightRun()` include
`started_by_id` and `started_by_name`, which are `NULL` for scheduled runs.
`mdGetFlightLogs()` returns line-oriented logs and accepts `limit`, `offset`,
and `order: 'asc' | 'desc'` for pagination from either end of the log.
For optional fields on `mdCreateFlight()` and `mdUpdateFlight()`, `undefined`
omits the named parameter and `null`
emits an explicit SQL `NULL`. MotherDuck treats explicit `NULL` values as clear
or empty values for nullable Flight options such as `requirementsTxt`, `config`,
and `flightSecretNames`. An empty `config: {}` is sent as a typed empty map and
an empty `flightSecretNames: []` as a typed empty `VARCHAR[]` list.
Use `maxRuntimeSec` on `mdCreateFlight()` or `mdUpdateFlight()` to cap each run
in seconds. Set it to `0` for no timeout, or omit it to use the plan default.
Use `instanceType` (`'F4'`, `'F8'`, `'F16'` or `'F32'`) to pick the Flight
size. Each plan offers a subset and uses its own default when you omit it.
Changing the size with `mdUpdateFlight()` creates a new version, and version
rows from `mdListFlightVersions()` and `mdGetFlightVersion()` report it as
`instance_type`. Summary rows include `owner_name`, and
`mdListFlights({ ownerOnly: true })` lists only the Flights you own.
`mdRunFlight()` also starts a Flight another user owns when they gave you run
access. The run uses the owner's settings, secrets and token, and `config` can
only override keys the Flight already defines. `mdListFlights()` does not list
Flights you can only run, so pass the Flight ID the owner shared. With run
access alone, `mdGetFlightRun()` reads the runs you started and reports other
runs as not found. `mdListFlightRuns()` refuses callers who are neither the
owner nor an organization admin, and `mdGetFlightLogs()` stays limited to them.

### Sync a Flight from GitHub

Use the current MotherDuck extension for DuckDB 2.0.1. Call
`mdListGitHubInstallations()` to find repositories the organization's GitHub
App can read. Each `MotherDuckGitHubInstallationRow` includes a bigint
`installation_id` and a list of repositories with `repo_full_name` and
`default_branch`.

The following example creates a Flight and reads its source commit. Replace
the repository and folder with one you trust. MotherDuck can post a GitHub
check when it syncs a Flight.

```typescript
import { sql } from 'drizzle-orm';
import {
  mdCreateFlightFromGitHub,
  mdUpdateFlightFromGitHub,
  type MotherDuckFlightGitHubSyncRow,
} from '@duckdbfan/drizzle-duckdb';

const [created] = await db.execute<MotherDuckFlightGitHubSyncRow>(sql`
  select * from ${mdCreateFlightFromGitHub({
    github: 'acme/data@main:flights/daily',
    name: 'daily-load',
  })}
`);
console.log(created.github.commit_sha, created.check_run_url);

// Run this later to pull changes from the same folder.
const refresh = mdUpdateFlightFromGitHub({ flightId: created.flight_id });
await db.execute(sql`select * from ${refresh}`);
```

- `github` takes `owner/repo[@ref][:path]`. The defaults are the repository's default branch and root folder. On update, omitting `github` or passing `null` syncs a [linked Flight](#link-a-flight-to-github) from its link, and otherwise reuses the most recent GitHub source. Pass a source when updating an inline Flight from GitHub for the first time.
- Each call syncs the source once. On update, a missing `requirements.txt` or `chart.mmd` clears the corresponding dependencies or chart.
- Both settings flags default to false. Set `includeConfig: true` to apply configuration, secret names, access token name, runtime limit and instance size from `flight.metadata.json`. **On update, this clears configuration and secret names omitted from the file.** Set `includeSchedule: true` to apply its `schedule_cron`. An empty string clears the schedule.
- On create, the name defaults to the metadata name or folder name. On update, omitting `name` or passing `null` keeps the current name. An empty name is invalid.
- Both calls return a Flight summary with `github` and a nullable `check_run_url`. An unchanged sync can keep the same version. Both `mdListFlightVersions()` and `mdGetFlightVersion()` expose `origin.github` with the repository, path, ref, commit SHA, optional commit subject and tree SHA. A version created directly has a null `origin`. Older extensions omit the column.

### Link a Flight to GitHub

`mdLinkFlightToGitHub()` keeps a Flight you own in sync with a folder on a
branch or tag. MotherDuck syncs it right away, then after every push. Like the
other GitHub helpers, it needs the current MotherDuck extension for DuckDB
2.0.1.

```typescript
import { sql } from 'drizzle-orm';
import {
  mdLinkFlightToGitHub,
  mdListFlights,
  type MotherDuckFlightGitHubSyncRow,
} from '@duckdbfan/drizzle-duckdb';

const [linked] = await db.execute<MotherDuckFlightGitHubSyncRow>(sql`
  select * from ${mdLinkFlightToGitHub({
    flightId: '80000000-0000-0000-0000-000000000001',
    github: 'acme/data@main:flights/daily',
    includeConfig: true,
  })}
`);
console.log(linked.github_link?.state);

const failed = await db.execute(sql`
  select flight_name, github_link.error
  from ${mdListFlights()}
  where github_link.state = 'sync_failed'
`);
```

- **Anyone who can push to the branch or tag changes code that runs with the Flight owner's access.** Protect the branch in GitHub.
- The ref must be a branch or a tag. A commit SHA is rejected. Without a ref, the link uses the branch that is the default at that moment and does not follow a later change.
- While the link is active, you can only change the source, dependencies and chart in GitHub. `includeConfig` and `includeSchedule` extend that to the settings and the schedule. The name stays editable.
- `mdUpdateFlightFromGitHub({ flightId })` syncs a linked Flight right away with the link's own settings.
- `mdPauseFlightGitHubLink(flightId)` stops syncing and unlocks the fields. `mdResumeFlightGitHubLink(flightId)` starts again and replaces edits made to synced fields in between. `mdUnlinkFlightFromGitHub(flightId)` removes the link and keeps the current version. All three return the Flight summary.
- Summary rows, such as those from `mdListFlights()` and `mdGetFlight()`, include `github_link` with the repository, ref, path, settings flags, `state`, `last_synced_sha` and `error`. It is null for a Flight that is not linked, and older extensions omit the column.
- MotherDuck does not retry the link call. After a timeout, read `github_link` before you call it again.

See the MotherDuck docs for [link states and sync behavior](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/flights/md-link-flight-to-github/).

### Query Flight usage

`mdFlightUsage()` returns the same rows as `md_information_schema.flight_usage`.
It requires the current MotherDuck extension for DuckDB 2.0.1 and permission
to read query history. Each `MotherDuckFlightUsageRow` represents one reported
successful run. Join on `run_id` to look up a run in `mdListFlightRuns(flightId)`.
Use run history to find failures.

```typescript
import { mdFlightUsage } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';

const hours = await db.execute(sql`
  select flight_id, flight_size, trigger_type,
         count(*) as runs, sum(flight_hours) as hours
  from ${mdFlightUsage()}
  where start_time >= now() - interval '7 days'
  group by flight_id, flight_size, trigger_type
  order by hours desc
`);
```

### Flight charts and grants

`mdCreateFlight()` and `mdUpdateFlight()` accept `metadata: { chart }`, for
example Mermaid flowchart source that describes the Flight's steps. On update,
an empty string clears the chart and `chart: null` leaves it unchanged.
Metadata that changes nothing is not an update on its own. MotherDuck rejects
an `mdUpdateFlight()` call whose only field is `metadata: {}` or
`metadata: { chart: null }` with "At least one of the following parameters
must be provided".
`chart` is the only metadata key MotherDuck accepts, and the helper throws on
any other key. `mdGetFlightVersion()` returns the version's chart in a
`metadata` MAP column. `db.execute` returns MAP values as key and value
entries, so select `metadata['chart']` to read it as a string.
Use `MotherDuckFlightVersionSummaryRow` for `mdListFlightVersions()`. Only `mdGetFlightVersion()` returns the full `MotherDuckFlightVersionRow` with `source_code`, `requirements_txt` and, on current clients, `metadata`. The native client returns `config` as an array of key and value entries too.

```typescript
import {
  mdGetFlightVersion,
  mdListFlightGrantees,
  mdUpdateFlight,
} from '@duckdbfan/drizzle-duckdb';

await db.execute(sql`
  select current_version
  from ${mdUpdateFlight({
    flightId,
    metadata: { chart: 'flowchart TD\n  extract[Extract] --> load[Load]' },
  })}
`);

const [version] = await db.execute<{ chart: string | null }>(sql`
  select metadata['chart'] as chart
  from ${mdGetFlightVersion(flightId, 2)}
`);

const grantees = await db.execute(sql`
  select grantee_name, grantee_type, privilege
  from ${mdListFlightGrantees(flightId)}
`);
```

`mdListFlightGrantees(flightId)` calls `md_list_flight_grantees`, the table
function behind `SHOW GRANTS ON FLIGHT`, and casts the ID to `UUID`. Rows match
`MotherDuckFlightGranteeRow`: `grantee_name`, `grantee_type` (`user`, `role`
or `organization`) and `privilege` (`run`). `grantee_name` is `NULL` when the
caller may read the Flight but not manage its grants. Grant and revoke access
with the `GRANT RUN ON FLIGHT '<id>' TO USER <name>, ROLE <name>, ORGANIZATION`
and `REVOKE RUN ON FLIGHT '<id>' FROM ...` statements.

## MotherDuck files and session identity

`mdListFiles(path, { limit })` lists one level of an `s3://` or `azure://`
path with your MotherDuck secrets. Rows have `name`, `type` (`file` or
`folder`), `size` and `last_modified`.

MotherDuck exposes the session's identity as SQL scalars. Use them to scope
queries to the caller:

```typescript
import {
  mdCurrentEmail,
  mdIsRoleInSession,
  mdSessionRoles,
} from '@duckdbfan/drizzle-duckdb';

const [me] = await db.execute(sql`
  select
    ${mdCurrentEmail()} as email,
    ${mdSessionRoles()} as roles,
    ${mdIsRoleInSession(['admin', 'analyst'])} as can_view
`);
```

`mdCurrentEmail()` returns `NULL` for service accounts. `mdIsRoleInSession()`
matches case-insensitively, follows the role hierarchy and returns `true` when
any listed role is held.

The role introspection table functions return the rows of the `SHOW` role
statements from a `SELECT`, so they can be filtered, joined and run by
read-only callers:

```typescript
import {
  mdListRoleMembers,
  mdListRoles,
  mdListRolesGrantedToRole,
  mdListRolesGrantedToUser,
} from '@duckdbfan/drizzle-duckdb';

const [member] = await db.execute<{ member_name: string }>(sql`
  select member_name
  from ${mdListRoleMembers('explorer')}
  where member_type = 'user' and email = ${'alice@example.com'}
`);
```

| Helper                           | Rows                                                                 | Matching statement                         |
| -------------------------------- | -------------------------------------------------------------------- | ------------------------------------------ |
| `mdListRoles()`                  | `MotherDuckRoleRow`: every role in the organization                  | `SHOW ALL ROLES`                           |
| `mdListRoleMembers(role)`        | `MotherDuckRoleMemberRow`: direct members, users then roles          | `SHOW USERS OF ROLE`, `SHOW ROLES OF ROLE` |
| `mdListRolesGrantedToUser(user)` | `MotherDuckGrantedRoleRow`: roles held directly or through hierarchy | `SHOW ROLES TO USER`                       |
| `mdListRolesGrantedToRole(role)` | `MotherDuckGrantedRoleRow`: roles a role inherits                    | `SHOW ROLES TO ROLE`                       |

Member rows set `email` and `is_service_account` to `NULL` for a role member
and `role_type` to `NULL` for a user member. Granted role rows mark direct
grants with `is_direct` and leave `granted_at` `NULL` for inherited roles.
MotherDuck refuses `NULL` arguments and roles that do not exist. Listing
members of a role or the roles of a role needs a full-scope token, and users
who are not admins see only roles within their own role hierarchy.
`mdSessionRoles()` and `mdIsRoleInSession()` are unchanged and remain the way to
check the current session's roles.

`config` entries are exposed to Flight code as environment variables using the
config key. Config keys must not be empty, cannot contain `=` or NULL bytes, and
cannot use the runtime names MotherDuck sets for every run: `MOTHERDUCK_TOKEN`,
`MOTHERDUCK_FLIGHTS_RUN`, `MOTHERDUCK_FLIGHT_ID`, `MOTHERDUCK_FLIGHT_RUN_ID` and
`MOTHERDUCK_HOST`. `MOTHERDUCK_HOST` holds the API host of the Flight's region,
so `duckdb.connect("md:")` inside a run connects to that region. Config values
cannot contain NULL bytes.
`flightSecretNames` references MotherDuck `TYPE flights` secrets. Each secret
param is exposed as `<SECRET_NAME>_<KEY>`, so a secret named `api_secret` with
param `API_KEY` becomes `API_SECRET_API_KEY`.

## OLAP builder (grouped measures)

```typescript
import { olap, sumN } from '@duckdbfan/drizzle-duckdb';

const query = olap(db)
  .from(orders)
  .groupBy({ region: orders.region })
  .selectNonAggregates(
    { sampleCustomer: orders.customerId },
    { anyValue: true }
  )
  .measures({
    units: sumN(orders.quantity),
    revenue: sumN(orders.total),
  })
  .orderBy(orders.region);

const rows = await query.run();
// { region: string; sampleCustomer: ...; units: number; revenue: number }[]
```

`groupBy()` takes named keys or an array:

| Form                                 | Result key      | Row type |
| ------------------------------------ | --------------- | -------- |
| `groupBy({ region: orders.region })` | `region`        | Inferred |
| `groupBy([orders.region])`           | `orders.region` | `any`    |

Group keys can be expressions, with or without parameters. The query groups by their position in the select list, so an alias can also be the name of a column:

```typescript
const month = sql<Date>`date_trunc(${'month'}, ${orders.createdAt})`;
await olap(db)
  .from(orders)
  .groupBy({ month })
  .measures({ revenue: sumN(orders.total) })
  .run();
```

Call `build()` instead of `run()` to get the select query and add `.limit()` or `.having()`. The class behind `olap()` is exported as `OlapBuilder`.
