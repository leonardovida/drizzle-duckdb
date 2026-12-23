import { sql } from 'drizzle-orm';
import { expect, expectTypeOf, test } from 'vitest';
import {
  DuckDBDialect,
  drizzle,
  mdCreateFlight,
  mdCreateFlightFromGitHub,
  mdFlightUsage,
  mdListGitHubInstallations,
  mdUpdateFlightFromGitHub,
  type MotherDuckFlightGitHubSyncRow,
  type MotherDuckFlightUsageRow,
  type MotherDuckFlightVersionRow,
  type MotherDuckFlightVersionSummaryRow,
  type MotherDuckGitHubInstallationRow,
} from '../src/index.ts';

const dialect = new DuckDBDialect();
const flightId = '80000000-0000-0000-0000-000000000001';

test('GitHub Flight helpers bind the source and only the requested settings', () => {
  const github = "acme/data@release/v1:team's jobs/daily";
  const create = dialect.sqlToQuery(
    mdCreateFlightFromGitHub({
      github,
      includeConfig: true,
      includeSchedule: false,
      name: "Today's load",
    })
  );
  expect(create.sql).toBe(
    'md_create_flight_from_github(github = $1, include_config = $2, include_schedule = $3, name = $4)'
  );
  expect(create.params).toEqual([github, true, false, "Today's load"]);

  const minimal = dialect.sqlToQuery(mdCreateFlightFromGitHub({ github }));
  expect(minimal.sql).toBe('md_create_flight_from_github(github = $1)');
  expect(minimal.params).toEqual([github]);
  const refresh = dialect.sqlToQuery(mdUpdateFlightFromGitHub({ flightId }));
  expect(refresh.sql).toBe('md_update_flight_from_github(flight_id = $1)');
  expect(refresh.params).toEqual([flightId]);
});

test('GitHub refresh keeps explicit NULLs and accepts SQL expressions', () => {
  const update = dialect.sqlToQuery(
    mdUpdateFlightFromGitHub({
      flightId: sql`cast(${flightId} as uuid)`,
      github: null,
      includeConfig: null,
      includeSchedule: sql`true`,
      name: null,
    })
  );
  expect(update.sql).toBe(
    'md_update_flight_from_github(flight_id = cast($1 as uuid), github = $2, include_config = $3, include_schedule = true, name = $4)'
  );
  expect(update.params).toEqual([flightId, null, null, null]);
});

test('GitHub sync rejects missing required inputs and blank overrides', () => {
  // @ts-expect-error Creation always needs a repository, including from JavaScript.
  expect(() => mdCreateFlightFromGitHub({})).toThrow(/source/);
  // @ts-expect-error Updates identify the Flight independently of its source.
  expect(() => mdUpdateFlightFromGitHub({ github: 'acme/data' })).toThrow(/ID/);
  for (const blank of ['', '  ']) {
    expect(() => mdCreateFlightFromGitHub({ github: blank })).toThrow(/source/);
    expect(() => mdUpdateFlightFromGitHub({ flightId: blank })).toThrow(/ID/);
    expect(() => mdUpdateFlightFromGitHub({ flightId, name: blank })).toThrow(
      /name/
    );
  }
});

test.each([false, true])(
  'Flight names and source stay strings with rejectStringArrayLiterals=%s',
  async (rejectStringArrayLiterals) => {
    const calls: unknown[][] = [];
    const db = drizzle(
      {
        async query(query, values) {
          calls.push((typeof query === 'string' ? values : query.values) ?? []);
          return { rows: [] };
        },
      },
      { rejectStringArrayLiterals }
    );
    const name = '{1,2}';
    const sourceCode = '{3,4}';
    await db.execute(sql`from ${mdCreateFlight({ name, sourceCode })}`);
    await db.execute(sql`from ${mdUpdateFlightFromGitHub({ flightId, name })}`);
    expect(calls).toEqual([
      [name, sourceCode],
      [flightId, name],
    ]);
  }
);

test('installation and usage rows preserve BIGINT, nested lists and per-run measures', async () => {
  const db = await drizzle(':memory:', { pool: false });
  try {
    await db.execute(sql`create macro md_list_github_installations() as table
      select 9007199254740993::bigint as installation_id, 'acme' as account_login,
        'active' as status, 'selected' as repository_selection,
        [{'repo_full_name': 'acme/data', 'default_branch': null::varchar}] as repositories`);
    const [installation] = await db.execute<MotherDuckGitHubInstallationRow>(
      sql`from ${mdListGitHubInstallations()}`
    );
    expect(installation.installation_id).toBe(9007199254740993n);
    expect(installation.repositories).toEqual([
      { repo_full_name: 'acme/data', default_branch: null },
    ]);

    await db.execute(sql`create macro md_flight_usage() as table
      select uuid() as run_id, timestamptz '2026-01-01 10:00:00+00' as start_time,
        timestamptz '2026-01-01 10:15:00+00' as end_time, uuid() as user_id,
        'alice' as user_name, uuid() as flight_id, 'daily' as flight_name,
        'F4' as flight_size, 'scheduled' as trigger_type, 0.25::double as flight_hours`);
    const [run] = await db.execute<MotherDuckFlightUsageRow>(
      sql`select * from ${mdFlightUsage()} where flight_name = ${'daily'}`
    );
    expect(run).toMatchObject({
      run_id: expect.any(String),
      start_time: new Date('2026-01-01T10:00:00Z'),
      end_time: new Date('2026-01-01T10:15:00Z'),
      trigger_type: 'scheduled',
      flight_hours: 0.25,
    });
  } finally {
    await db.close();
  }
});

test('both version shapes expose the same optional GitHub source as a sync', () => {
  expectTypeOf<MotherDuckFlightGitHubSyncRow>().toExtend<
    Record<string, unknown>
  >();
  expectTypeOf<MotherDuckFlightVersionRow['origin']>().toEqualTypeOf<
    MotherDuckFlightVersionSummaryRow['origin']
  >();
  expectTypeOf<MotherDuckFlightVersionSummaryRow['origin']>().toEqualTypeOf<
    | { github: MotherDuckFlightGitHubSyncRow['github'] | null }
    | null
    | undefined
  >();
});
