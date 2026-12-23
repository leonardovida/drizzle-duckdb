import { DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  CliUsageError,
  isLocalDatabasePath,
  parseArgs,
} from '../src/bin/duckdb-introspect-args.ts';
import { closeDuckDbInstance } from '../src/client.ts';

// Bundled like the published binary and run on Node, which its shebang names.
// Inside the repository, so that Node finds the external packages.
const tmpRoot = path.join(process.cwd(), 'test/.tmp');
let binDir: string;
let binPath: string;

beforeAll(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  binDir = fs.mkdtempSync(path.join(tmpRoot, 'introspect-cli-'));
  binPath = path.join(binDir, 'duckdb-introspect.mjs');
  execFileSync(
    'bun',
    [
      'build',
      './src/bin/duckdb-introspect.ts',
      '--target=node',
      '--packages=external',
      `--outfile=${binPath}`,
    ],
    { stdio: 'pipe', timeout: 20_000 }
  );
}, 30_000);

afterAll(() => {
  fs.rmSync(binDir, { recursive: true, force: true });
});

/** The time limit turns a process that hangs into a failed test. */
function runCli(cwd: string, args: string[]) {
  return spawnSync('node', [binPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
}

describe('duckdb-introspect parseArgs', () => {
  test('parses value and boolean flags', () => {
    const options = parseArgs([
      '--url',
      ':memory:',
      '--db',
      'analytics',
      '--schema',
      'a, b,,c',
      '--out',
      'out/schema.ts',
      '--json',
      'out/meta.json',
      '--include-views',
      '--use-pg-time',
      '--import-base',
      '../helpers.ts',
    ]);
    expect(options).toMatchObject({
      help: false,
      url: ':memory:',
      database: 'analytics',
      schemas: ['a', 'b', 'c'],
      outFile: path.resolve(process.cwd(), 'out/schema.ts'),
      outMeta: path.resolve(process.cwd(), 'out/meta.json'),
      includeViews: true,
      useCustomTimeTypes: false,
      importBasePath: '../helpers.ts',
    });
  });

  test('uses defaults when only --url is given', () => {
    const options = parseArgs(['--url', 'db.duckdb']);
    expect(options.outFile).toBe(
      path.resolve(process.cwd(), 'drizzle/schema.ts')
    );
    expect(options.outMeta).toBeUndefined();
    expect(options.allDatabases).toBe(false);
    expect(options.useCustomTimeTypes).toBe(true);
    expect(options.ducklake).toBeUndefined();
  });

  test('parses DuckLake options', () => {
    const options = parseArgs([
      '--url',
      ':memory:',
      '--ducklake-catalog',
      './lake.duckdb',
      '--ducklake-alias',
      'lake',
      '--ducklake-no-use',
      '--ducklake-data-path',
      './data',
      '--ducklake-read-only',
      '--ducklake-data-inlining-row-limit',
      '10',
    ]);
    expect(options.ducklake).toEqual({
      catalog: './lake.duckdb',
      alias: 'lake',
      use: false,
      attachOptions: {
        dataPath: './data',
        readOnly: true,
        dataInliningRowLimit: 10,
      },
    });
  });

  test('returns help without validating the rest', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['--url', ':memory:', '-h', '--bogus']).help).toBe(true);
  });

  test('rejects a value flag followed by another flag', () => {
    expect(() => parseArgs(['--url', '--out', 'x.ts'])).toThrow(
      new CliUsageError('Missing value for --url')
    );
  });

  test('rejects a value flag at the end of argv', () => {
    expect(() => parseArgs(['--url', ':memory:', '--out'])).toThrow(
      'Missing value for --out'
    );
  });

  test.each(['--database', '--out', '--json'])(
    'rejects an empty value for %s in both forms',
    (flag) => {
      expect(() => parseArgs([flag, ''])).toThrow(CliUsageError);
      expect(() => parseArgs([flag + '='])).toThrow(CliUsageError);
    }
  );

  test('rejects unknown options and stray arguments', () => {
    expect(() => parseArgs(['--url', ':memory:', '--bogus'])).toThrow(
      'Unknown option --bogus'
    );
    expect(() => parseArgs(['--url', ':memory:', 'extra'])).toThrow(
      'Unexpected argument "extra"'
    );
  });

  test('rejects invalid numeric values', () => {
    for (const value of ['abc', '1.5', '-1', '']) {
      expect(() =>
        parseArgs([
          '--ducklake-catalog',
          'x',
          '--ducklake-data-inlining-row-limit',
          value,
        ])
      ).toThrow(CliUsageError);
    }
  });

  test('collects repeated --ducklake-meta-parameter values', () => {
    const options = parseArgs([
      '--ducklake-catalog',
      'x',
      '--ducklake-meta-parameter',
      'type=duckdb',
      '--ducklake-meta-parameter',
      'note=a=b',
    ]);
    expect(options.ducklake?.attachOptions).toEqual({
      metaParameters: { type: 'duckdb', note: 'a=b' },
    });
    expect(() =>
      parseArgs(['--ducklake-catalog', 'x', '--ducklake-meta-parameter', '=v'])
    ).toThrow('expected KEY=VALUE');
  });

  test('rejects the removed --ducklake-meta-parameter-name flag', () => {
    expect(() =>
      parseArgs([
        '--ducklake-catalog',
        'x',
        '--ducklake-meta-parameter-name',
        'y',
      ])
    ).toThrow(
      new CliUsageError(
        "--ducklake-meta-parameter-name is no longer supported. Use --ducklake-meta-parameter KEY=VALUE, which emits META_<KEY> 'VALUE'."
      )
    );
  });

  test('accepts --flag=value', () => {
    const options = parseArgs([
      '--url=:memory:',
      '--schema=a,b',
      '--out=out/schema.ts',
      '--ducklake-catalog=lake.duckdb',
      '--ducklake-meta-parameter=type=duckdb',
    ]);
    expect(options).toMatchObject({
      url: ':memory:',
      schemas: ['a', 'b'],
      outFile: path.resolve(process.cwd(), 'out/schema.ts'),
    });
    expect(options.ducklake).toEqual({
      catalog: 'lake.duckdb',
      attachOptions: { metaParameters: { type: 'duckdb' } },
    });
    expect(() => parseArgs(['--url='])).toThrow(
      new CliUsageError('Missing value for --url')
    );
    expect(() =>
      parseArgs(['--url', ':memory:', '--include-views=false'])
    ).toThrow(new CliUsageError('--include-views does not take a value'));
  });

  test('returns help even after an invalid argument', () => {
    expect(parseArgs(['--bogus', '--help']).help).toBe(true);
    expect(parseArgs(['--url', '-h']).help).toBe(true);
  });

  test('rejects a --schema value without schema names', () => {
    for (const value of ['', ',', ' , ']) {
      expect(() => parseArgs(['--url', ':memory:', '--schema', value])).toThrow(
        new CliUsageError('--schema needs at least one schema name')
      );
    }
    expect(() => parseArgs(['--url', ':memory:', '--schemas='])).toThrow(
      'Missing value for --schemas'
    );
  });

  test('merges repeated --schema flags', () => {
    const options = parseArgs([
      '--schema',
      'a,b',
      '--schemas',
      'b',
      '--schema=c',
    ]);
    expect(options.schemas).toEqual(['a', 'b', 'c']);
  });

  test('treats only plain paths as local database files', () => {
    for (const url of [
      'app.duckdb',
      './db/app.duckdb',
      '/tmp/app',
      'C:\\db\\app.duckdb',
    ]) {
      expect(isLocalDatabasePath(url)).toBe(true);
    }
    for (const url of [
      ':memory:',
      ':memory:named',
      'md:',
      'md:my_db',
      'motherduck:my_db',
      's3://bucket/app.duckdb',
      'https://example.com/app.duckdb',
    ]) {
      expect(isLocalDatabasePath(url)).toBe(false);
    }
  });

  test('rejects DuckLake options without a catalog', () => {
    expect(() => parseArgs(['--url', ':memory:', '--ducklake-load'])).toThrow(
      'DuckLake requires --ducklake-catalog'
    );
  });
});

describe('duckdb-introspect binary targets', () => {
  let cwd: string;
  const handWritten = '// hand-written schema\n';

  beforeAll(async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'duckdb-introspect-'));
    const instance = await DuckDBInstance.create(path.join(cwd, 'app.duckdb'));
    const connection = await instance.connect();
    await connection.run(`create table users (id integer primary key)`);
    await connection.run(`create schema empty_schema`);
    connection.closeSync();
    await closeDuckDbInstance(instance);
  });

  afterAll(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function run(...args: string[]) {
    fs.writeFileSync(path.join(cwd, 'schema.ts'), handWritten);
    const result = runCli(cwd, [
      '--url',
      'app.duckdb',
      '--out',
      'schema.ts',
      ...args,
    ]);
    return {
      ...result,
      schemaTs: fs.readFileSync(path.join(cwd, 'schema.ts'), 'utf8'),
    };
  }

  test('reads a write-protected database while another process reads it', async () => {
    const file = path.join(cwd, 'app.duckdb');
    fs.chmodSync(file, 0o444);
    const reader = await DuckDBInstance.create(file, {
      access_mode: 'READ_ONLY',
    });
    try {
      const result = run();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.schemaTs).toContain('pgSchema("main")');
    } finally {
      await closeDuckDbInstance(reader);
      fs.chmodSync(file, 0o644);
    }
  }, 30_000);

  test('fails without writing when the database does not exist', () => {
    const result = run('--database', 'app_typo');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Database "app_typo" not found. Attached databases: "app"\n'
    );
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('refuses colliding schema and JSON output paths before writing either one', () => {
    const result = run('--json', './schema.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--out and --json');
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('refuses an alias of the local database as an output file', () => {
    // Work on a copy so a regression cannot affect this suite's database.
    const copy = path.join(cwd, 'copy.duckdb');
    const alias = path.join(cwd, 'metadata.json');
    fs.copyFileSync(path.join(cwd, 'app.duckdb'), copy);
    const before = fs.readFileSync(copy);
    fs.linkSync(copy, alias);
    const result = run('--url', copy, '--json', alias);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--json');
    expect(result.schemaTs).toBe(handWritten);
    expect(fs.readFileSync(copy).equals(before)).toBe(true);
  }, 30_000);

  test('refuses a local DuckLake catalog as an output before attach', () => {
    const result = run('--ducklake-catalog', 'duckdb:schema.ts');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--out');
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('an invalid JSON destination leaves an existing schema untouched', () => {
    const result = run('--json', cwd);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--json');
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('writes and refreshes separate schema and JSON files', () => {
    const metadata = path.join(cwd, 'catalog.json');
    for (let i = 0; i < 2; i++) {
      const result = run('--json', metadata);
      expect(result.status).toBe(0);
      expect(result.schemaTs).toContain('mainSchema.table("users"');
      expect(JSON.parse(fs.readFileSync(metadata, 'utf8'))).toMatchObject([
        { name: 'users' },
      ]);
    }
  }, 30_000);

  test('fails without creating a missing local database file', () => {
    const result = run('--url', 'app_typo.duckdb');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Database file ${JSON.stringify(path.join(fs.realpathSync(cwd), 'app_typo.duckdb'))} does not exist`
    );
    expect(result.schemaTs).toBe(handWritten);
    expect(fs.existsSync(path.join(cwd, 'app_typo.duckdb'))).toBe(false);
  }, 30_000);

  test('accepts --flag=value on the command line', () => {
    const result = run('--url=app.duckdb', '--schema=main');
    expect(result.status).toBe(0);
    expect(result.schemaTs).toContain('mainSchema.table("users"');
  }, 30_000);

  test('validates an explicit database even with all-databases', () => {
    const result = run('--database', 'app_typo', '--all-databases');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Database "app_typo" not found');
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('fails without writing when a schema does not exist', () => {
    const result = run('--schema', 'main,mian');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Schema "mian" not found in database "app"'
    );
    expect(result.schemaTs).toBe(handWritten);
  }, 30_000);

  test('warns but writes when an existing schema has no tables', () => {
    const result = run('--schema', 'empty_schema');
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('no tables matched');
    expect(result.schemaTs).not.toContain('pgSchema');
  }, 30_000);

  test('writes the schema when the targets exist', () => {
    const result = run('--database', 'app', '--schema', 'main');
    expect(result.status).toBe(0);
    expect(result.schemaTs).toContain('mainSchema.table("users"');
  }, 30_000);
});

describe('duckdb-introspect binary', () => {
  test('exits with code 2 on usage errors without opening a database', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'duckdb-introspect-'));
    try {
      const result = runCli(cwd, ['--url', '--out', 'x.ts']);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Missing value for --url');
      expect(fs.readdirSync(cwd)).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
