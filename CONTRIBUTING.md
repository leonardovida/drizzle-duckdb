# Contributing

Thanks for helping improve `@duckdbfan/drizzle-duckdb`. This guide covers local
setup, checks, and releases. See `AGENTS.md` for code style and test layout.

## Setup

The project uses [Bun](https://bun.sh) for installs and scripts.

```sh
bun install
```

## Checks

Run these before opening a pull request. CI runs the same commands.

```sh
bun run test                                      # Vitest suite
bun run test:coverage                             # Vitest suite with coverage thresholds
bun run typecheck                                 # type check (source and tests)
bunx prettier --check .                           # formatting
bun run build                                     # build dist/
```

Use `bunx prettier --write .` to fix formatting. Tests that need MotherDuck
skip unless `MOTHERDUCK_TOKEN` is set.

## Git hooks

The repository ships hooks in `.githooks/`. They are not enabled by default.
To run the formatting and type checks before each commit and the test suite
before each push, point Git at them once per clone:

```sh
git config core.hooksPath .githooks
```

If you use [pre-commit](https://pre-commit.com), run `pre-commit install`
instead. It uses `.pre-commit-config.yaml`, which adds file checks and gitleaks.

## Pull requests

- Keep changes focused and add tests for DuckDB specific behavior.
- Use short, imperative commit subjects, for example `Add migrator to exports`.
- Describe behavior changes and schema or migration updates in the PR.

## Peer dependency range

Every `@duckdb/node-api` build is published as `X.Y.Z-r.N`, which semver treats
as a prerelease. A range matches such a build only through a clause on the same
`X.Y.Z`, so each new DuckDB patch release needs its own clause in
`peerDependencies`. The `Peer range watch` workflow runs
`bun run check:peer-range` daily and fails when a published build is not
covered. To extend the range, add the clause in `package.json` and in
`test/package-config.test.ts`, bump the dev copy, and release.

## Releases

### Public release lines

Publish stable Drizzle ORM 0.x updates from `2.x` as ordinary v2 releases on
npm `latest`. Publish Drizzle ORM 1.0 release candidate updates from `main`
as v3 prereleases on npm `next`. Both packages are public. Keep each release
PR on its own base branch and link both install commands in the release notes.
Compare changes against the previous tag on the same line.

For a new upstream version, compare npm's stable 0.x versions and numbered
1.0 release candidates with the development pins and published adapter tags.
Exclude snapshots. Check open PRs, merged work and publish runs before starting
or resuming a release. If an upstream version is already covered, skip it.
If registry or CI state is unclear, resolve it before publishing. Retain the
minimum supported peers, test the new peer and port shared fixes to both lines
where applicable. Review each diff, fix findings, merge after CI passes and
tag only the reviewed merge. Verify both npm tags, install the new package
and check that the GitHub prerelease flag matches its line.

### Publish a version

1. Bump `version` in `package.json`.
2. Run `bun run typecheck`, `bun run test`, `bun run build` and `bun run check:package`.
3. Commit with a message like `Release v1.3.2` and merge the release PR.
4. Tag the merged commit as `v1.3.2` and push the tag. This triggers the publish
   workflow, which creates a GitHub release after publication succeeds.

Creating a GitHub release from an existing tag also triggers publication.

After the stable release is available, publish the same version under
`@leonardovida-md/drizzle-neo-duckdb`. Check that `2.x` still matches the
release and skip versions already on npm. Run
`gh workflow run publish-legacy.yml --ref 2.x` for npm `latest`.
Verify both installations and include both package names in the release notes.
For v3 candidates, follow the [separate workflow on main](https://github.com/leonardovida/drizzle-duckdb/blob/main/.github/workflows/publish-legacy.yml).

The publish workflow checks that the tag equals `v` plus the `package.json`
version and skips versions that are already on npm. Versions with a
prerelease suffix, such as `1.6.0-1`, publish under the `next` dist-tag.
Other versions publish under `latest`. For manually created GitHub releases,
the release's prerelease flag determines the dist-tag.
