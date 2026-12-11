import { sql } from 'drizzle-orm';
import { expect, expectTypeOf, test } from 'vitest';
import {
  DuckDBDialect,
  mdGetGuide,
  mdListGuideGrantees,
  mdListGuides,
  mdListGuideVersions,
  type MotherDuckFlightVersionSummaryRow,
  type MotherDuckGuideDetailRow,
  type MotherDuckGuideGranteeRow,
  type MotherDuckGuideSummaryRow,
  type MotherDuckGuideVersionRow,
} from '../src/index.ts';

const dialect = new DuckDBDialect();
const id = '80000000-0000-0002-0000-000000000001';

test('Guide lookups bind IDs, preserve SQL expressions and omit absent options', () => {
  expect(dialect.sqlToQuery(mdListGuides()).sql).toBe('md_list_guides()');
  const latest = dialect.sqlToQuery(mdGetGuide(id));
  expect(latest.sql).toBe('md_get_guide(id = CAST($1 AS UUID))');
  expect(latest.params).toEqual([id]);
  const version = dialect.sqlToQuery(mdGetGuide(sql`uuid()`, 2));
  expect(version.sql).toBe(
    'md_get_guide(id = CAST(uuid() AS UUID), version = $1)'
  );
  expect(version.params).toEqual([2]);
  const history = dialect.sqlToQuery(
    mdListGuideVersions(id, { limit: 3, offset: 0 })
  );
  expect(history.sql).toBe(
    'md_list_guide_versions(id = CAST($1 AS UUID), "LIMIT" = $2, "OFFSET" = $3)'
  );
  expect(history.params).toEqual([id, 3, 0]);
  const grants = dialect.sqlToQuery(mdListGuideGrantees(id));
  expect(grants.sql).toBe('md_list_guide_grantees(CAST($1 AS UUID))');
  expect(grants.params).toEqual([id]);
});

test('Guide topic and reference filters bind identifiers as data', () => {
  const topic = "Finance/What's new";
  const catalog = dialect.sqlToQuery(
    mdListGuides({
      topic,
      reference: {
        type: 'catalog',
        url: 'md:sales',
        schema: 'main',
        table: "Q1's data",
        column: 'total',
      },
      limit: 10,
    })
  );
  expect(catalog.sql).toContain('reference = struct_pack(');
  expect(catalog.sql).not.toContain(topic);
  expect(catalog.params).toEqual([
    topic,
    'catalog',
    'md:sales',
    'main',
    "Q1's data",
    'total',
    null,
    null,
    null,
    10,
  ]);
  const object = dialect.sqlToQuery(
    mdListGuides({ reference: { type: 'flight', uuid: id } })
  );
  expect(object.sql).toContain('uuid := CAST($8 AS UUID)');
  expect(object.params).toEqual([
    'flight',
    null,
    null,
    null,
    null,
    null,
    null,
    id,
  ]);
  const base = { type: 'catalog', url: 'md:sales' } as const;
  expect(() =>
    mdListGuides({ reference: { ...base, table: 'orders' } })
  ).toThrow(/schema/);
  expect(() =>
    mdListGuides({ reference: { ...base, column: 'total' } })
  ).toThrow(/requires a table/);
  expect(() =>
    mdListGuides({
      reference: { ...base, schema: 'main', table: 'a', view: 'b' },
    })
  ).toThrow(/only one/);
  expect(() => mdListGuides({ reference: { ...base, url: 'sales' } })).toThrow(
    /md:/
  );
  expect(() => mdListGuides({ reference: { type: 'dive', uuid: '' } })).toThrow(
    /UUID/
  );
});

test('Guide result types support db.execute and distinguish historical versions', () => {
  expectTypeOf<MotherDuckGuideDetailRow>().toExtend<MotherDuckGuideSummaryRow>();
  expectTypeOf<MotherDuckGuideDetailRow['version']>().toBeNumber();
  expectTypeOf<
    | MotherDuckGuideGranteeRow
    | MotherDuckGuideSummaryRow
    | MotherDuckGuideVersionRow
  >().toExtend<Record<string, unknown>>();
  expectTypeOf<MotherDuckFlightVersionSummaryRow>().not.toHaveProperty(
    'source_code'
  );
  expectTypeOf<{ key: string; value: string }[]>().toExtend<
    MotherDuckFlightVersionSummaryRow['config']
  >();
});
