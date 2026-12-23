# Codex Agent Guide

## Instruction Order

- Follow system and developer messages first.
- Then follow workspace or repo guides such as this file.
- More specific AGENTS.md files override broader ones.
- If instructions conflict, ask the user.

## Safety

- Avoid destructive commands unless the user asks.
- Keep changes focused on the task.
- Do not print secrets or private data.

## Workflow

- Read `README.md`, `CONTRIBUTING.md`, and `git status` before edits.
- For the public API, start with [docs/llms.txt](docs/llms.txt). The same file ships in the npm package. Keep its examples and the README quick start runnable with `bun run check:package` after building.
- Report security issues as described in `SECURITY.md`, not in public issues.
- Prefer `rg` for search and `apply_patch` for edits.
- Use Bun for installs and scripts.
- For multi step tasks, write a short plan and update it.
- Run relevant tests or linters when practical and report results.

## Deliverables

- Summarize what changed, where, and why.
- Reference file paths with line numbers.

# Repository Guidelines

## Project Structure and Modules

- Source lives in `src/` (`driver.ts`, `session.ts`, `dialect.ts`, `columns.ts`, `client.ts`, `pool.ts`, `migrator.ts` and others) with public reexports from `src/index.ts`. SQL rewriting and result mapping live in `src/sql/`. See `docs/architecture.md` for a module map.
- Build artifacts in `dist/*.mjs` and `dist/*.d.ts` are generated. Do not edit them by hand. `bun.lock` and `node_modules/` are managed by Bun.
- Tests live in `test/`. `test/duckdb.test.ts` mirrors upstream Drizzle Postgres coverage and is long. Add new specs in `test/<feature>.test.ts` unless you need to touch the big suite. Migration snapshots for integration runs sit in `test/drizzle2/pg` and DuckDB specific migrations in `test/duckdb/pg`. `meta/` holds the journals.

## Build, Test, and Development

- Use Bun. Main commands are `bun install`, `bun run build`, `bun run build:declarations`, `bun run test`, and `bun run t`. `bun run test` runs Vitest. Plain `bun test` starts Bun's own test runner instead, so do not use it.
- ESM only. `moduleResolution` is `bundler` and imports include `.ts` extensions. Keep relative paths explicit and prefer `import type` when you only need types.
- Do not add Postgres JSON or JSONB columns. The dialect rejects them. Use `duckDbJson` if you need DuckDB JSON.

## Coding Style and Patterns

- Use 2 space indentation and trailing commas on multi line literals. Prefer named exports over defaults. Helpers use camelCase and classes use PascalCase.
- Collapse reexports in `src/index.ts` and stick to modern syntax such as `??` and optional chaining. Avoid `any` unless DuckDB bindings lack types.
- Document DuckDB compared with Postgres behavior inline, such as aliasing or result mapping quirks in `src/sql/selection.ts`, `src/sql/result-mapper.ts`, and `DuckDBSelectBuilder` (`src/select-builder.ts`).

## DuckDB Runtime Notes

- The repo develops and tests against `@duckdb/node-api@2.0.1-r.1` (the dev dependency). The peer range starts at `1.4.4` and also covers the 1.5 line, so avoid APIs that older supported clients lack, and gate tests on behavior that differs between DuckDB 1.x and 2.0 with `version()` from `@duckdb/node-api`. On 2.0, close a streaming result that was not read to the end with `closeSync()`, or it blocks its connection. For hermetic runs, use `DuckDBInstance.create(':memory:')` or `DuckDBConnection.create`.
- Clean up connections with `closeSync`, `close`, or `disconnectSync`. Avoid leaving `.duckdb` files in the repo.
- Custom column helpers live in `src/columns.ts` (`duckDbStruct`, `duckDbMap`, `duckDbBlob`). For JSON like structures, use these helpers or Drizzle custom types, not Postgres JSON columns.

## Testing Guidelines

- Use Vitest only. Share utilities via `test/utils.ts`. When exercising migrations, mirror layouts under `test/drizzle2/pg/meta` or `test/duckdb/pg/meta` and keep snapshots in sync.
- The large `test/duckdb.test.ts` sets up sequences and schemas in `beforeAll` and `beforeEach`. Follow that pattern or create fresh tables in new files to avoid cross test bleed.
- Regression tests should cover DuckDB specific branches such as aliasing, selection mapping, transaction handling, and migrator behavior.
- Perf benchmarks run with `bun run bench`, which calls `bun x vitest bench --run test/perf --pool=threads --maxWorkers=1 --no-file-parallelism` on Vitest 5. Register each benchmark with `perfBench()` from `test/perf/setup.ts`, which wraps the `bench` test fixture and pins the iteration settings. Use `bun run perf:run` and `bun run perf:compare` to record and compare results.

## Commit and Pull Request Guidelines

- Use short, imperative subjects under 72 chars, for example `Add migrator to exports`.
- Include a body when documenting workarounds or DuckDB quirks. Reference DuckDB tickets inline.
- PRs should link issues, summarize behavior changes, call out schema and migration updates, and attach `bun run test` and `bun run build` output. Screenshots help when showing SQL traces or planner output.

## Release Process

- Bump the `package.json` version.
- Run `bun run build` and `bun run test` when practical.
- Commit with a message like `Release v1.3.2`.
- Tag the commit as `v1.3.2`.
- Create a GitHub release from the tag to trigger the publish pipeline.

## Repository Content

- This repository is public and user-facing. Never commit files that record how the work was done, such as sweep reports, review findings, plans, session notes or agent summaries.
- Put that context in the PR description or commit message instead.
- Markdown in the repository is limited to user documentation (`README.md`, `docs/`, examples) and contributor guides (`CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md`, `CLAUDE.md`).

## Writing Style

- Avoid em dashes and sentence dashes.
- Avoid semicolons.
- Avoid heavy adjectives and adverbs.
- Avoid using an ampersand in sentences.
