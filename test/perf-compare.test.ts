import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test } from 'vitest';
import {
  compareBenchmarks,
  loadNormalizedFile,
  loadNormalizedRuns,
  mergeBenchmarkRuns,
  normalizePerfFile,
  parseArgs,
  renderComparison,
  regressionFailures,
} from '../scripts/compare-perf.ts';
import {
  buildVitestArgs,
  parseArgs as parseRunArgs,
} from '../scripts/run-perf.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    rmSync(dir, { force: true, recursive: true });
  }
});

describe('compare-perf', () => {
  test('normalizes current action-bench rows', () => {
    const rows = normalizePerfFile([
      { name: 'scan', unit: 'ops/s', value: 100, range: 1.5 },
    ]);

    expect(rows).toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 1.5 },
    ]);
  });

  test('normalizes legacy perf output', () => {
    const rows = normalizePerfFile({
      results: [{ name: 'scan', hz: 100, rme: 1.5 }],
    });

    expect(rows).toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 1.5 },
    ]);
  });

  test('reads saved Vitest groups, ignoring skipped benchmarks and rejecting duplicates', () => {
    const scan = { benchmarks: [{ name: 'scan', hz: 100, rme: 1.5 }] };
    const skipped = { benchmarks: [{ name: 'skipped' }] };
    const lookup = { benchmarks: [{ name: 'lookup', hz: 800 }] };
    expect(
      normalizePerfFile({
        files: [{ groups: [scan, skipped] }, { groups: [lookup] }],
      })
    ).toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 1.5 },
      { name: 'lookup', opsPerSecond: 800, relativeMargin: 0 },
    ]);
    expect(() =>
      normalizePerfFile({ files: [{ groups: [scan, scan] }] })
    ).toThrow(/duplicate/i);
    expect(() => normalizePerfFile({ files: [{ groups: [skipped] }] })).toThrow(
      /no measurements/
    );
  });

  test('loads current and legacy files from disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'compare-perf-'));
    tempDirs.push(dir);

    const currentPath = join(dir, 'current.json');
    const legacyPath = join(dir, 'legacy.json');

    writeFileSync(
      currentPath,
      JSON.stringify([{ name: 'scan', value: 100, range: 2 }]),
      'utf8'
    );
    writeFileSync(
      legacyPath,
      JSON.stringify({ results: [{ name: 'scan', hz: 90, rme: 3 }] }),
      'utf8'
    );

    await expect(loadNormalizedFile(currentPath)).resolves.toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 2 },
    ]);
    await expect(loadNormalizedFile(legacyPath)).resolves.toEqual([
      { name: 'scan', opsPerSecond: 90, relativeMargin: 3 },
    ]);
  });

  test('flags only negative deltas as regression risk', () => {
    const rows = compareBenchmarks(
      [{ name: 'scan', opsPerSecond: 100, relativeMargin: 1 }],
      [
        { name: 'scan', opsPerSecond: 92, relativeMargin: 1 },
        { name: 'insert', opsPerSecond: 130, relativeMargin: 1 },
      ],
      5
    );

    expect(rows).toEqual([
      {
        name: 'insert',
        previous: undefined,
        next: { name: 'insert', opsPerSecond: 130, relativeMargin: 1 },
        percentChange: undefined,
        isRegressionRisk: false,
      },
      {
        name: 'scan',
        previous: { name: 'scan', opsPerSecond: 100, relativeMargin: 1 },
        next: { name: 'scan', opsPerSecond: 92, relativeMargin: 1 },
        percentChange: -8,
        isRegressionRisk: true,
      },
    ]);
  });

  test('renders missing and regression rows', () => {
    const output = renderComparison([
      {
        name: 'insert',
        previous: undefined,
        next: { name: 'insert', opsPerSecond: 130, relativeMargin: 1 },
        percentChange: undefined,
        isRegressionRisk: false,
      },
      {
        name: 'scan',
        previous: { name: 'scan', opsPerSecond: 100, relativeMargin: 1 },
        next: { name: 'scan', opsPerSecond: 92, relativeMargin: 1 },
        percentChange: -8,
        isRegressionRisk: true,
      },
    ]);

    expect(output).toContain('insert: missing in old run');
    expect(output).toContain(
      'scan: 100.00 -> 92.00 ops/sec (-8.00% slower) regression risk'
    );
  });

  test('parses threshold flag and positional args', () => {
    expect(parseArgs(['--threshold', '7.5', 'old.json', 'new.json'])).toEqual({
      previousPath: 'old.json',
      nextPath: 'new.json',
      threshold: 7.5,
      failOnRegression: false,
      allowNew: false,
    });
  });

  test('rejects invalid measurements, units and duplicate names', () => {
    for (const value of [0, -1, NaN, Infinity])
      expect(() => normalizePerfFile([{ name: 'scan', value }])).toThrow();
    expect(() =>
      normalizePerfFile([{ name: 'scan', value: 1, unit: 'ms' }])
    ).toThrow();
    expect(() =>
      normalizePerfFile([
        { name: 'scan', value: 1 },
        { name: 'scan', value: 2 },
      ])
    ).toThrow();
    expect(() => normalizePerfFile([])).toThrow();
    expect(() => parseArgs(['--threshold', '5oops', 'old', 'new'])).toThrow();
  });

  test('gates confirmed drops and missing measurements, accounting for uncertainty', () => {
    const old = [{ name: 'scan', opsPerSecond: 100, relativeMargin: 1 }];
    expect(
      regressionFailures(
        compareBenchmarks(old, [{ ...old[0]!, opsPerSecond: 50 }], 5),
        5
      )
    ).toEqual(['scan']);
    expect(
      regressionFailures(
        compareBenchmarks(
          old,
          [{ ...old[0]!, opsPerSecond: 94, relativeMargin: 10 }],
          5
        ),
        5
      )
    ).toEqual([]);
    expect(regressionFailures(compareBenchmarks(old, [], 5), 5)).toEqual([
      'scan',
    ]);
    expect(regressionFailures(compareBenchmarks([], old, 5), 5)).toEqual([
      'scan',
    ]);
    expect(regressionFailures(compareBenchmarks([], old, 5), 5, true)).toEqual(
      []
    );
  });
});

describe('package script targets', () => {
  test('local bun script targets exist', () => {
    const packageJson = JSON.parse(
      readFileSync(join(__dirname, '..', 'package.json'), 'utf8')
    ) as {
      scripts?: Record<string, string>;
    };

    const missingTargets = Object.values(packageJson.scripts ?? [])
      .map((script) => {
        const match = script.match(/^bun run (scripts\/[^\s]+)$/);
        return match?.[1];
      })
      .filter((target): target is string => Boolean(target))
      .filter((target) => !existsSync(join(__dirname, '..', target)));

    expect(missingTargets).toEqual([]);
  });
});

describe('run-perf', () => {
  test('passes one run flag followed by all benchmark filters', () => {
    const args = buildVitestArgs('/tmp/bench.json', [
      'test/perf/query.bench.ts',
      'test/perf/pool.bench.ts',
    ]);

    expect(args.filter((arg) => arg === '--run')).toHaveLength(1);
    expect(args.slice(-3)).toEqual([
      '--run',
      'test/perf/query.bench.ts',
      'test/perf/pool.bench.ts',
    ]);
  });

  test('writes the JSON reporter output to the given file', () => {
    const args = buildVitestArgs('/tmp/bench.json', []);

    expect(args).toContain('--reporter=json');
    expect(args).toContain('--outputFile.json=/tmp/bench.json');
    expect(args).not.toContain('--outputJson');
  });

  test('reads ops/sec as 1000 over the mean latency in ms', () => {
    const task = (name: string, mean: number, rme: number) => ({
      name,
      latency: { mean, rme },
      // Mean of per-sample rates, which is not the recorded value.
      throughput: { mean: 2000 / mean, rme: 1 },
      period: mean,
      totalTime: mean * 10,
      rank: 1,
    });
    const report = {
      testResults: [
        {
          assertionResults: [
            {
              title: 'scan',
              benchmarks: [
                { name: 'scans > scan', tasks: [task('scan', 4, 2)] },
              ],
            },
            {
              title: 'lookup',
              benchmarks: [
                {
                  name: 'scans > lookup',
                  tasks: [
                    task('lookup', 0.5, 1.5),
                    { ...task('stored', 1, 0), fromStore: true },
                  ],
                },
              ],
            },
            { title: 'plain test', benchmarks: [] },
          ],
        },
      ],
    };

    expect(normalizePerfFile(report)).toEqual([
      { name: 'scan', opsPerSecond: 250, relativeMargin: 2 },
      { name: 'lookup', opsPerSecond: 2000, relativeMargin: 1.5 },
    ]);
    expect(() => normalizePerfFile({ testResults: [] })).toThrow(
      /no measurements/
    );
    const broken = { ...task('broken', 1, 1), latency: undefined };
    expect(() =>
      normalizePerfFile({
        testResults: [
          { assertionResults: [{ benchmarks: [{ tasks: [broken] }] }] },
        ],
      })
    ).toThrow(/Invalid measurement/);
  });

  test('parses benchmark output and filters separately', () => {
    expect(
      parseRunArgs([
        '--gha-output',
        'action-bench.json',
        'test/perf/query.bench.ts',
      ])
    ).toEqual({
      ghaOutput: 'action-bench.json',
      runFilters: ['test/perf/query.bench.ts'],
    });
  });
});

describe('repeated perf runs', () => {
  test('averages runs and widens the margin to the spread between them', () => {
    const merged = mergeBenchmarkRuns([
      [
        { name: 'scan', opsPerSecond: 90, relativeMargin: 2 },
        { name: 'steady', opsPerSecond: 100, relativeMargin: 3 },
      ],
      [
        { name: 'scan', opsPerSecond: 110, relativeMargin: 1 },
        { name: 'steady', opsPerSecond: 100, relativeMargin: 1 },
      ],
    ]);

    expect(merged).toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 10 },
      { name: 'steady', opsPerSecond: 100, relativeMargin: 3 },
    ]);
  });

  test('drops a benchmark missing from any run so the gate reports it', () => {
    const merged = mergeBenchmarkRuns([
      [
        { name: 'scan', opsPerSecond: 100, relativeMargin: 1 },
        { name: 'flaky', opsPerSecond: 50, relativeMargin: 1 },
      ],
      [{ name: 'scan', opsPerSecond: 100, relativeMargin: 1 }],
    ]);
    expect(merged.map((row) => row.name)).toEqual(['scan']);
    expect(
      regressionFailures(
        compareBenchmarks(
          [
            { name: 'scan', opsPerSecond: 100, relativeMargin: 1 },
            { name: 'flaky', opsPerSecond: 50, relativeMargin: 1 },
          ],
          merged,
          5
        ),
        5
      )
    ).toEqual(['flaky']);
  });

  test('loads comma-separated run lists from disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-runs-'));
    tempDirs.push(dir);
    const first = join(dir, 'a.json');
    const second = join(dir, 'b.json');
    writeFileSync(
      first,
      JSON.stringify([{ name: 'scan', unit: 'ops/s', value: 80, range: 1 }])
    );
    writeFileSync(
      second,
      JSON.stringify([{ name: 'scan', unit: 'ops/s', value: 120, range: 1 }])
    );

    expect(await loadNormalizedRuns(`${first},${second}`)).toEqual([
      { name: 'scan', opsPerSecond: 100, relativeMargin: 20 },
    ]);
    expect(await loadNormalizedRuns(first)).toEqual([
      { name: 'scan', opsPerSecond: 80, relativeMargin: 1 },
    ]);
  });
});
