import { DuckDBInstance, version } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { sql, type SQL } from 'drizzle-orm';
import { taxiSampleQuery } from '../example/motherduck-nyc-taxi.ts';
import { drizzle } from '../src';
import { introspect } from '../src/introspect';
import {
  mdCreateFlightFromGitHub,
  mdCurrentEmail,
  mdFlightLogs,
  mdFlightUsage,
  mdGetFlightLogs,
  mdGetFlightRun,
  mdGetFlightVersion,
  mdGetGuide,
  mdGetJobVersion,
  mdIsRoleInSession,
  mdJobVersions,
  mdListDives,
  mdListDiveGrantees,
  mdListFlightGrantees,
  mdListFlights,
  mdListFlightVersions,
  mdLinkFlightToGitHub,
  mdListGitHubInstallations,
  mdPauseFlightGitHubLink,
  mdResumeFlightGitHubLink,
  mdListGuides,
  mdListGuideGrantees,
  mdListGuideVersions,
  mdListRoleMembers,
  mdListRoles,
  mdListRolesGrantedToRole,
  mdListRolesGrantedToUser,
  mdSessionRoles,
  mdUnlinkFlightFromGitHub,
  mdUpdateFlightFromGitHub,
} from '../src/motherduck.ts';
import { mdPromptJev } from '../src/jev.ts';
import { expect, test } from 'vitest';

const motherduckToken = process.env.MOTHERDUCK_TOKEN;
const skipMotherduck = !motherduckToken || process.env.SKIP_MOTHERDUCK === '1';
const MOTHERDUCK_TRANSIENT_ERROR_PATTERNS = [
  /DEADLINE_EXCEEDED/i,
  /request timed out/i,
  /Could not connect to MotherDuck/i,
];
const MOTHERDUCK_UNAVAILABLE_ERROR_PATTERNS = [
  /failed to resolve extension version from server response/i,
  /Web Authentication Redirect/i,
  /redirect=https?:\/\/api\.motherduck\.com\/extension_version/i,
];
let warnedAboutUnavailableMotherDuck = false;

function isTransientMotherDuckError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return MOTHERDUCK_TRANSIENT_ERROR_PATTERNS.some((pattern) =>
    pattern.test(error.message)
  );
}

function isUnavailableMotherDuckError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return MOTHERDUCK_UNAVAILABLE_ERROR_PATTERNS.some((pattern) =>
    pattern.test(error.message)
  );
}

function warnAboutUnavailableMotherDuck(error: Error): void {
  if (warnedAboutUnavailableMotherDuck) {
    return;
  }

  warnedAboutUnavailableMotherDuck = true;
  console.warn(`Skipping MotherDuck integration assertions: ${error.message}`);
}

async function runWithMotherDuckRetry<T>(
  operation: () => Promise<T>,
  attempts = 3
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (attempt === attempts || !isTransientMotherDuckError(error)) {
        throw error;
      }

      await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('MotherDuck operation failed');
}

async function runWithMotherDuckAccess<T>(
  operation: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await runWithMotherDuckRetry(operation);
  } catch (error) {
    if (error instanceof Error && isUnavailableMotherDuckError(error)) {
      warnAboutUnavailableMotherDuck(error);
      return undefined;
    }
    throw error;
  }
}

test('the taxi example uses an attached share across pooled connections', async () => {
  const db = await drizzle(':memory:', { pool: { size: 2 } });
  try {
    await db.execute(sql`attach ':memory:' as sample_data`);
    await db.execute(sql`create schema sample_data.nyc`);
    await db.execute(sql`create table sample_data.nyc.taxi as
      select timestamp '2020-11-01' as tpep_pickup_datetime, null as passenger_count,
             1.5 as trip_distance, 20 as total_amount, 3 as tip_amount`);
    const sample = await taxiSampleQuery(db);
    const [trips, totals] = await Promise.all([
      db.select().from(sample),
      db.execute(sql`select sum(total_amount) as amount from ${sample}`),
    ]);
    expect(trips).toEqual([
      {
        pickupTime: new Date('2020-11-01T00:00:00Z'),
        passengerCount: null,
        tripDistance: 1.5,
        totalAmount: 20,
        tipAmount: 3,
      },
    ]);
    expect(totals).toEqual([{ amount: 20 }]);
  } finally {
    await db.close();
  }
});

if (skipMotherduck) {
  test.skip('MotherDuck integration requires MOTHERDUCK_TOKEN');
} else {
  test('runs the MotherDuck NYC taxi example with or without the sample share', async () => {
    const completed = await runWithMotherDuckAccess(async () => {
      const instance = await DuckDBInstance.create('md:', {
        motherduck_token: motherduckToken,
      });
      const connection: DuckDBConnection = await instance.connect();
      const db = drizzle(connection);

      try {
        const taxiSample = await taxiSampleQuery(db);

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

        expect(trips.length).toBeGreaterThan(0);
        trips.forEach((trip) => {
          expect(trip.pickupTime).toBeInstanceOf(Date);
          expect(typeof trip.tripDistance).toBe('number');
          expect(typeof trip.totalAmount).toBe('number');
        });

        const tipByPassengers = await db
          .select({
            passengers: taxiSample.passengerCount,
            avgFare: sql<number>`avg(${taxiSample.totalAmount})`,
            avgTip: sql<number>`avg(${taxiSample.tipAmount})`,
          })
          .from(taxiSample)
          .groupBy(taxiSample.passengerCount)
          .orderBy(sql`avg(${taxiSample.tipAmount}) desc`)
          .limit(5);

        expect(tipByPassengers.length).toBeGreaterThan(0);
        expect(Number(tipByPassengers[0].avgTip)).toBeGreaterThan(0);
        for (let i = 1; i < tipByPassengers.length; i++) {
          expect(Number(tipByPassengers[i - 1].avgTip)).toBeGreaterThanOrEqual(
            Number(tipByPassengers[i].avgTip)
          );
        }
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    });

    if (completed === undefined) {
      return;
    }
  }, 120_000);

  test('introspection filters to current database and excludes sample_data tables', async () => {
    const completed = await runWithMotherDuckAccess(async () => {
      const instance = await DuckDBInstance.create('md:', {
        motherduck_token: motherduckToken,
      });
      const connection: DuckDBConnection = await instance.connect();
      const db = drizzle(connection);

      try {
        // Get the current database name
        const dbRows = await db.execute<{ current_database: string }>(
          sql`SELECT current_database() as current_database`
        );
        const currentDatabase = dbRows[0]?.current_database;
        expect(currentDatabase).toBeDefined();

        // Run introspection with default settings (should filter to current database)
        const result = await introspect(db, {
          schemas: ['main'],
        });

        // Verify that tables from sample_data.nyc are NOT included
        const tableNames = result.files.metaJson.map((t) => t.name);
        expect(tableNames).not.toContain('taxi');
        expect(tableNames).not.toContain('weather');

        // The generated schema should not reference sample_data
        expect(result.files.schemaTs).not.toContain('sample_data');
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    });

    if (completed === undefined) {
      return;
    }
  }, 120_000);

  test('attach_mode=single attaches only the named database', async () => {
    await runWithMotherDuckAccess(async () => {
      const options = { motherduck_token: motherduckToken };
      const workspace = await drizzle({ connection: { path: 'md:', options } });
      let database: string | undefined;
      try {
        const [row] = await workspace.execute<{ name: string }>(
          sql`select current_database() as name`
        );
        database = row?.name;
      } finally {
        await workspace.close();
      }
      expect(database).toBeDefined();

      const db = await drizzle({
        connection: { path: `md:${database}?attach_mode=single`, options },
      });
      try {
        const rows = await db.execute<{ database_name: string }>(sql`
          select database_name from duckdb_databases() where type = 'motherduck'
        `);
        expect(rows.map((row) => row.database_name)).toEqual([database]);
      } finally {
        await db.close();
      }
    });
  }, 120_000);

  test('Flight run helpers expose current result columns', async () => {
    const completed = await runWithMotherDuckAccess(async () => {
      const instance = await DuckDBInstance.create('md:', {
        motherduck_token: motherduckToken,
      });
      const connection: DuckDBConnection = await instance.connect();
      const db = drizzle(connection);

      try {
        const columns = await db.execute<{ column_name: string }>(sql`
          describe select *
          from ${mdGetFlightLogs(sql`uuid()`, sql`0::ubigint`, {
            limit: 1,
            offset: 0,
            order: 'desc',
          })}
        `);

        expect(columns.map((column) => column.column_name)).toEqual([
          'line_number',
          'reported_at',
          'line',
        ]);

        const legacyColumns = await db.execute<{ column_name: string }>(sql`
          describe select *
          from ${mdFlightLogs(sql`uuid()`, sql`0::ubigint`)}
        `);
        expect(legacyColumns.map((column) => column.column_name)).toEqual([
          'logs',
        ]);

        const runColumns = await db.execute<{ column_name: string }>(sql`
          describe select *
          from ${mdGetFlightRun(sql`uuid()`, sql`0::ubigint`)}
        `);
        expect(runColumns.map((column) => column.column_name)).toEqual([
          'run_id',
          'flight_id',
          'flight_name',
          'flight_version',
          'config',
          'run_number',
          'is_scheduled',
          'status',
          'created_at',
          'started_at',
          'ended_at',
          'scheduled_at',
          'cancelled_at',
          'exit_code',
          'started_by_id',
          'started_by_name',
        ]);
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    });

    if (completed === undefined) {
      return;
    }
  }, 120_000);

  test('Flight, Dive, Guide and session helpers expose current MotherDuck columns', async () => {
    await runWithMotherDuckAccess(async () => {
      const instance = await DuckDBInstance.create('md:', {
        motherduck_token: motherduckToken,
      });
      const connection: DuckDBConnection = await instance.connect();
      const db = drizzle(connection);
      const describeColumns = async (source: SQL) =>
        (
          await db.execute<{ column_name: string }>(
            sql`describe select * from ${source}`
          )
        ).map((column) => column.column_name);

      try {
        expect(
          await describeColumns(mdListFlights({ ownerOnly: true, limit: 1 }))
        ).toContain('owner_name');
        const flightVersions = await describeColumns(
          mdListFlightVersions(sql`uuid()`)
        );
        expect(flightVersions).toContain('instance_type');
        const jobColumns = await describeColumns(mdJobVersions(sql`uuid()`));
        expect(jobColumns).toEqual([
          'version_id',
          'job_id',
          'version',
          'created_at',
          'md_token_name',
          'md_secret_names',
          'config',
          'source_code',
          'requirements_txt',
        ]);
        expect(await describeColumns(mdGetJobVersion(sql`uuid()`, 1))).toEqual(
          jobColumns
        );
        for (const omitted of ['source_code', 'requirements_txt', 'metadata']) {
          expect(flightVersions).not.toContain(omitted);
        }
        const guideColumns = [
          'id',
          'topic',
          'title',
          'description',
          'owner_id',
          'owner_name',
          'access',
          'current_version',
          'created_at',
          'updated_at',
        ];
        expect(
          await describeColumns(
            mdListGuides({
              topic: 'analytics',
              limit: 1,
              reference: {
                type: 'catalog',
                url: 'md:sample_data',
                schema: 'nyc',
                table: 'taxi',
              },
            })
          )
        ).toEqual(guideColumns);
        expect(await describeColumns(mdGetGuide(sql`uuid()`, 1))).toEqual([
          ...guideColumns,
          'version',
          'version_change_comment',
          'version_external_id',
          'version_created_at',
          'references',
          'content',
        ]);
        expect(await describeColumns(mdListGuideVersions(sql`uuid()`))).toEqual(
          ['version', 'change_comment', 'external_id', 'created_at']
        );
        expect(await describeColumns(mdListGuideGrantees(sql`uuid()`))).toEqual(
          ['grantee_name', 'grantee_type', 'privilege']
        );
        expect(await describeColumns(mdListDives({ limit: 1 }))).toEqual(
          expect.arrayContaining(['status', 'status_applies_to_version'])
        );
        const detail = await describeColumns(
          mdGetFlightVersion(sql`uuid()`, 1)
        );
        expect(detail).toContain('metadata');
        if (!version().startsWith('v1.')) {
          expect(flightVersions).toContain('origin');
          expect(detail).toContain('origin');
          expect(await describeColumns(mdListGitHubInstallations())).toEqual([
            'installation_id',
            'account_login',
            'status',
            'repository_selection',
            'repositories',
          ]);
          // DESCRIBE binds the writes without contacting GitHub or changing a Flight.
          const flightId = '80000000-0000-0000-0000-000000000001';
          const create = mdCreateFlightFromGitHub({
            github: 'example/data@main:flights/daily',
            includeConfig: true,
            includeSchedule: false,
            name: 'daily',
          });
          const update = mdUpdateFlightFromGitHub({
            flightId,
            github: null,
            name: null,
          });
          const link = mdLinkFlightToGitHub({
            flightId,
            github: 'example/data@main:flights/daily',
            includeConfig: true,
            includeSchedule: false,
          });
          const summary = await describeColumns(mdListFlights());
          expect(summary).toContain('github_link');
          for (const helper of [
            mdPauseFlightGitHubLink,
            mdResumeFlightGitHubLink,
            mdUnlinkFlightFromGitHub,
          ]) {
            expect(await describeColumns(helper(flightId))).toEqual(summary);
          }
          for (const sync of [create, update, link]) {
            expect(await describeColumns(sync)).toEqual([
              ...summary,
              'github',
              'check_run_url',
            ]);
          }
          const origin = await db.execute<{ column_name: string }>(sql`
            describe select origin.github.repo_full_name, origin.github.path,
              origin.github.ref, origin.github.commit_sha, origin.github.commit_subject,
              origin.github.tree_sha from ${mdListFlightVersions(flightId)}
          `);
          expect(origin.map((field) => field.column_name)).toEqual([
            'repo_full_name',
            'path',
            'ref',
            'commit_sha',
            'commit_subject',
            'tree_sha',
          ]);
          expect(await describeColumns(mdFlightUsage())).toEqual([
            'run_id',
            'start_time',
            'end_time',
            'user_id',
            'user_name',
            'flight_id',
            'flight_name',
            'flight_size',
            'trigger_type',
            'flight_hours',
          ]);
        }
        expect(
          await describeColumns(mdListFlightGrantees(sql`uuid()`))
        ).toEqual(['grantee_name', 'grantee_type', 'privilege']);
        expect(await describeColumns(mdListDiveGrantees(sql`uuid()`))).toEqual([
          'grantee_name',
          'grantee_type',
          'privilege',
        ]);
        expect(await describeColumns(mdListRoles())).toEqual([
          'role_name',
          'role_type',
          'included_roles',
          'created_at',
        ]);
        expect(await describeColumns(mdListRoleMembers('explorer'))).toEqual([
          'member_type',
          'member_name',
          'email',
          'is_service_account',
          'role_type',
          'granted_at',
        ]);
        for (const source of [
          mdListRolesGrantedToUser('someone'),
          mdListRolesGrantedToRole('explorer'),
        ]) {
          expect(await describeColumns(source)).toEqual([
            'role_name',
            'role_type',
            'is_direct',
            'granted_at',
          ]);
        }

        // Binding prompt_jev checks the image input shape without a model call.
        const describeType = async (expression: SQL) =>
          (
            await db.execute<{ column_type: string }>(
              sql`describe select ${expression} as result`
            )
          )[0]?.column_type;
        expect(
          await describeType(
            mdPromptJev(new Uint8Array([0xff, 0xd8]), {
              instructions: 'Does `image` show a duck?',
            })
          )
        ).toBe('DOUBLE');
        expect(
          await describeType(
            mdPromptJev(
              { name: 'receipt', image: sql`'\\xFF'::BLOB`, format: 'png' },
              { box: 'the total in `receipt`' }
            )
          )
        ).toContain('box STRUCT');
        expect(
          await describeType(
            mdPromptJev('My order never arrived', {
              instructions: 'Does this request a refund?',
              model: 'jev-1.16.0',
            })
          )
        ).toBe('DOUBLE');

        const [identity] = await db.execute<{
          roles: string[];
          any_role: boolean;
          no_role: boolean;
        }>(sql`
          select
            ${mdCurrentEmail()} as email,
            ${mdSessionRoles()} as roles,
            ${mdIsRoleInSession(['missing_role', 'other_missing_role'])} as any_role,
            ${mdIsRoleInSession([])} as no_role
        `);
        expect(Array.isArray(identity?.roles)).toBe(true);
        expect(identity?.any_role).toBe(false);
        expect(identity?.no_role).toBe(false);
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    });
  }, 120_000);
}
