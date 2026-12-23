---
layout: default
title: Installation
parent: Getting Started
nav_order: 1
---

# Installation

Install Drizzle DuckDB and its peer dependencies, `drizzle-orm` and `@duckdb/node-api`.

For stable Drizzle ORM 0.40.1 through 0.45, use the [v2 documentation](https://github.com/leonardovida/drizzle-duckdb/tree/2.x) and the default npm release (`latest`).

```bash
npm install @duckdbfan/drizzle-duckdb drizzle-orm @duckdb/node-api
```

For the public v3 release candidate, install the adapter with `@next` and Drizzle ORM 1.0 with `@rc` as shown below. The two packages have separate version numbers and npm tags.

## Package Installation

**Using bun:**

```bash
bun add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

**Using npm:**

```bash
npm install @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

**Using pnpm:**

```bash
pnpm add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

**Using yarn:**

```bash
yarn add @duckdbfan/drizzle-duckdb@next drizzle-orm@rc @duckdb/node-api
```

## Peer Dependencies

- **`drizzle-orm`**: version 1.0.0-rc.5 or a later release candidate, or a 1.x release from 1.0.0. npm snapshot builds such as `1.0.0-rc.4-5d5b77c` are outside the range. drizzle-orm 1.0 is a release candidate at the time of writing, and the `latest` tag on npm still installs 0.45. Install it with the `rc` tag, as in `drizzle-orm@rc`.
- **`@duckdb/node-api`**: version 1.4.4 or newer and below 1.6.0, or 2.0.1 or newer and below 2.1.0. The `-r.N` release builds in those ranges, such as `1.4.4-r.1`, `1.5.6-r.2` and `2.0.1-r.1`, also match. 2.0.0 is excluded because MotherDuck does not accept DuckDB 2.0.0 clients. The repository develops and tests against `2.0.1-r.1`, and CI also runs the suite on `1.4.4-r.1`, `1.5.0-r.1` and `1.5.6-r.2`.

## Requirements

- **Node.js** 22 or newer.
- **Bun** 1.0 or newer also works.
- Native module support. The DuckDB client does not run in browser or edge environments.

## TypeScript Configuration

If using TypeScript, ensure your `tsconfig.json` includes:

```json
{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "esModuleInterop": true
  }
}
```

## Verify Installation

Create a test file to verify everything works:

```typescript
// test.ts
import { drizzle } from '@duckdbfan/drizzle-duckdb';
import { sql } from 'drizzle-orm';

async function test() {
  const db = await drizzle(':memory:');
  try {
    const result = await db.execute(sql`SELECT 'Hello, DuckDB!' as message`);
    console.log(result[0].message); // Hello, DuckDB!
  } finally {
    await db.close();
  }
}

test();
```

Run it:

```bash
bun test.ts
# or
npx tsx test.ts
```

## Optional: Drizzle Kit

For migrations, you can also install Drizzle Kit:

```bash
bun add -d drizzle-kit@rc
```

See [Migrations]({{ '/features/migrations' | relative_url }}) for setup details.

## Next Steps

- [Quick Start]({{ '/getting-started/quick-start' | relative_url }}): create your first schema and queries
- [Database Connection]({{ '/core/connection' | relative_url }}): connection patterns and options
