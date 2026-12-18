#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Exercise the published tarball from outside this repository so self-imports
// and local source paths cannot conceal missing exports or declarations.
const directory = await mkdtemp(
  path.join(tmpdir(), 'drizzle-duckdb-consumer-')
);
try {
  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', directory], {
      encoding: 'utf8',
    })
  ) as { filename: string }[];
  const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
    name: string;
    devDependencies: Record<string, string>;
  };
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        [manifest.name]: `file:${path.join(directory, packed[0]!.filename)}`,
        '@duckdb/node-api':
          process.env.CONSUMER_DUCKDB_VERSION ??
          manifest.devDependencies['@duckdb/node-api'],
        'drizzle-orm':
          process.env.CONSUMER_DRIZZLE_VERSION ??
          manifest.devDependencies['drizzle-orm'],
      },
    })
  );
  execFileSync('bun', ['install'], {
    cwd: directory,
    stdio: 'inherit',
    timeout: 90_000,
  });
  const consumer = `import { drizzle } from '${manifest.name}';
import { duckDbList, duckDbTimestamp } from '${manifest.name}/helpers';
import { sql } from 'drizzle-orm';
import { integer, pgTable } from 'drizzle-orm/pg-core';
const table = pgTable('consumer_items', { id: integer('id'), values: duckDbList<number>('items', 'INTEGER'), createdAt: duckDbTimestamp('created_at') });
const db = await drizzle(':memory:', { pool: false, decimalMode: 'string' });
try {
  const rows = await db.execute(sql\`select 42::integer as answer\`);
  if (rows[0]?.answer !== 42) throw new Error('Packed consumer returned incorrect result');
  // The SQL parser is loaded lazily. Exercise a structural rewrite from the
  // installed ESM entry point, where a missing runtime dependency would fail.
  const series = await db.execute(sql\`select n from generate_series(1, 2) as n order by n\`);
  if (series[0]?.n !== 1n || series[1]?.n !== 2n) throw new Error('Packed generate_series rewrite failed');
  await db.execute(sql\`create table consumer_items(id integer, items integer[], created_at timestamp)\`);
  await db.insert(table).values({ id: 1, values: [1, 2], createdAt: new Date('2024-01-01T00:00:00Z') });
  const [row] = await db.select().from(table);
  if (row?.values?.length !== 2 || !(row.createdAt instanceof Date)) throw new Error('Packed consumer decoding failed');
} finally { await db.close(); }
`;
  await writeFile(
    path.join(directory, 'consumer.mjs'),
    consumer.replace('duckDbList<number>', 'duckDbList')
  );
  await writeFile(path.join(directory, 'consumer.ts'), consumer);
  execFileSync('node', ['consumer.mjs'], { cwd: directory, stdio: 'inherit' });
  // Exercise the examples exactly as a user or coding agent finds them,
  // including subpath resolution and dependencies from the installed tarball.
  const packageDir = path.join(directory, 'node_modules', manifest.name);
  const cliHelp = execFileSync(
    'node',
    [path.join(packageDir, 'dist/duckdb-introspect.mjs'), '--help'],
    { cwd: directory, encoding: 'utf8' }
  );
  if (!cliHelp.includes(`${manifest.name}/helpers`)) {
    throw new Error('CLI help names a different package for generated imports');
  }
  const context = execFileSync(
    'node',
    ['-p', `require.resolve('${manifest.name}/llms.txt')`],
    { cwd: directory, encoding: 'utf8' }
  ).trim();
  const examples = [context, path.join(packageDir, 'README.md')];
  for (const [index, file] of examples.entries()) {
    const text = await readFile(file, 'utf8');
    const snippet = /^## Quick Start\s+```typescript\n([\s\S]*?)\n```/im.exec(
      text
    )?.[1];
    if (!snippet) throw new Error(`Missing quick start in ${file}`);
    const name = `quick-start-${index}.ts`;
    await writeFile(path.join(directory, name), snippet);
    execFileSync('bun', [name], { cwd: directory, stdio: 'inherit' });
  }
  // Run the compiler under Bun. The TypeScript 7 launcher does not start on
  // the minimum Node runtime, where this script checks the packed consumer.
  execFileSync(
    'bun',
    [
      path.resolve('node_modules/.bin/tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      'consumer.ts',
      'quick-start-0.ts',
      'quick-start-1.ts',
    ],
    { cwd: directory, stdio: 'inherit' }
  );
  console.log('Packed consumer runtime and type checks passed');
} finally {
  await rm(directory, { recursive: true, force: true });
}
