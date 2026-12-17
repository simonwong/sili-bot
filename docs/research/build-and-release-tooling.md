# Build and release tooling: Rslib vs tsc, pnpm 12, Changesets, npm trusted publishing

Researched 2026-12-17 for the move to pnpm + Changesets + npm publishing. Claims are cited to primary sources. Facts marked **verified locally** were checked against the installed packages or by running the tools in this repo.

## Decision summary

| Question | Decision |
| --- | --- |
| Bundle with Rslib? | **No. Keep `tsc -p tsconfig.build.json` (TypeScript 7 / tsgo).** Revisit when the conditions below apply. |
| Package manager | pnpm, pinned via `package.json#packageManager` (`pnpm@12.14.0`). No `pnpm-workspace.yaml` needed yet. |
| Changelog | Changesets 3.x with the default `@changesets/cli/changelog` generator (works offline, needs no token). |
| Publishing | GitHub Actions (`.github/workflows/release.yml`) using `changesets/action@v2` sub-actions with npm trusted publishing (OIDC). No long-lived `NPM_TOKEN`. |

## 1. Rslib vs plain tsc

What Rslib (Rspack + SWC, built on Rsbuild) adds:

- Bundle or bundleless output, and several formats (ESM / CJS / UMD / MF) from one config. <https://rslib.rs/config/lib/bundle>, <https://rslib.rs/guide/basic/output-structure>
- Node target by default, with built-ins externalized and shims for `__dirname` / `import.meta.url`. <https://rslib.rs/guide/solution/nodejs>, <https://rslib.rs/config/lib/shims>
- `autoExternal`: `dependencies` / `peerDependencies` stay external, devDeps get bundled. <https://rslib.rs/config/lib/auto-external>
- Shebang through `banner.js`. Minification through SWC. <https://rslib.rs/config/lib/banner>
- SWC does **not** type-check, so the docs recommend a separate `tsc --noEmit`. <https://rslib.rs/config/lib/dts>
- `dts.tsgo` turns on automatically with TypeScript 7+, so bundleless dts works with tsgo. Bundled dts goes through api-extractor, and whether that works with TS 7 is unverified. <https://rslib.rs/config/lib/dts#dtstsgo>, <https://rslib.rs/guide/advanced/dts>
- Rspack treats `new URL(..., import.meta.url)` as an asset reference and rewrites it. Our `PACKAGE_ROOT = new URL('..', import.meta.url)` would need an opt-out (`/* rspackIgnore: true */`). <https://rslib.rs/guide/advanced/static-assets>

Why none of this helps Sili Bot today:

- **Zero runtime dependencies.** Inlining deps, the main reason to bundle a CLI, does nothing here.
- **ESM-only, CLI-only.** There is no programmatic API (no `main` / `exports`), so dual CJS/ESM output and dts bundling don't apply. Node ≥ 20 runs the `ES2022` / `NodeNext` output as-is.
- **Shebang is already handled** by [`bin/silibot.mjs`](../../bin/silibot.mjs).
- **tsgo already type-checks and emits in one fast step.** Rslib would split that into SWC plus `tsc --noEmit`, and add Rspack native binaries to devDeps.
- **Unbundled, unminified output keeps stack traces readable** in user bug reports. It also avoids the `import.meta.url` asset-rewrite risk for `PACKAGE_ROOT`.

Rslib becomes worthwhile if any of these happen:

- you add runtime dependencies but still want a zero-dependency install,
- you publish a programmatic API that needs CJS + ESM or a rolled-up `.d.ts`,
- you need to support older Node syntax targets,
- a measurable cold-start win from a single-file bundle shows up,
- you adopt the Rstack toolchain (Rstest / Rslint) anyway.

Related change: `tsconfig.build.json` still emits `.d.ts`, because `test/*.ts` type-checks against `../dist/*.js`. `package.json#files` now ships only `dist/**/*.js`, so declarations stay out of the tarball (**verified locally** with `pnpm pack --dry-run`).

## 2. pnpm 11 / 12 notes for this repo

- pnpm 11 made `pnpm publish` native (no npm CLI fallback), required Node ≥ 22 for the JS distribution, and moved settings to `pnpm-workspace.yaml`. `.npmrc` now holds only auth/registry, and `package.json#pnpm` is no longer read. <https://pnpm.io/blog/releases/11.0>, <https://pnpm.io/settings>
- pnpm 12 is a Rust rewrite shipped as a standalone binary, with the same commands, settings and lockfile as 11. Unknown keys in `pnpm-workspace.yaml` are now errors. <https://pnpm.io/blog/releases/12.0>
- **Dependency build scripts** are blocked by default (`strictDepBuilds: true`). Approve them with the `allowBuilds` map or `pnpm approve-builds`. Our current devDeps install without approvals (**verified locally**). <https://pnpm.io/settings#allowbuilds>
- **`minimumReleaseAge`** defaults to 1440 minutes since v11: package versions published within the last 24h are not installed. <https://pnpm.io/settings#minimumreleaseage>
- **Lifecycle scripts:**
  - `pnpm pack` and `pnpm publish` run `prepare`, which builds `dist/` (**verified locally**).
  - The root `prepare` also runs on every `pnpm install`. That is intentional: it keeps `npm install -g github:simonwong/sili-bot#<sha>` working, because `dist/` is gitignored.
  - `prepare` calls `tsc` directly rather than `pnpm run build`, so it also works for users installing from Git with npm.
- **Packing strips `packageManager`** and publish-lifecycle scripts from the published manifest (**verified locally**, `pnpm help pack`).
- **No `pnpm link --global`.** pnpm 12's `pnpm link` has no `--global` flag (**verified locally**), so the README keeps `npm link` for the local global install.

## 3. Changesets + npm publishing

- `@changesets/cli` 3.x requires Node `^22.11 || ^24 || >=26` and pnpm ≥ 10 (**verified locally**, its `package.json`).
  - CI still tests the CLI itself on Node 20. pnpm only warns on devDependency engine mismatches unless `engineStrict` is set.
  - Release jobs run on Node 24.
- `changeset publish` detects pnpm and runs `pnpm publish --access <access> --tag <tag> --no-git-checks` (**verified locally**, `@changesets/cli/dist/getPublishPlan.mjs`).
- **CHANGELOG insertion:** new entries go right before the first heading matching `/^#{1,6}\s+\d+\.\d+/m`, so the intro at the top of `CHANGELOG.md` stays in place. That is why the old `## [0.1.0] - 2026-12-15` heading became `## 0.1.0` (**verified locally**, `@changesets/apply-release-plan` `updateChangelog`, plus a `changeset version` dry run).
- **`@changesets/changelog-github`** adds PR and author links, but every `changeset version` run then needs `GITHUB_TOKEN`. That is not worth it for a single maintainer. <https://github.com/changesets/changesets/tree/main/packages/changelog-github>
- **`changesets/action@v2`:**
  - Inputs are kebab-case, and the token must go through `github-token` (the `GITHUB_TOKEN` env var is ignored).
  - For trusted publishing, the docs recommend the `select-mode` / `version` / `pack` / `publish` sub-actions, with `id-token: write` granted only to the publish job. `release.yml` follows that layout.
  - Sources: <https://github.com/changesets/action>, <https://changesets.dev/guide/automating>
- **npm trusted publishing:**
  - Requires a GitHub-hosted runner and `id-token: write`. Provenance is attached automatically for public repos. <https://docs.npmjs.com/trusted-publishers>, <https://docs.npmjs.com/generating-provenance-statements>
  - pnpm publishes natively with OIDC and logs fallbacks with `--loglevel=debug`. <https://pnpm.io/cli/publish>
  - Leave `registry-url` off `actions/setup-node`: a token written to `.npmrc` can pre-empt OIDC. <https://github.com/actions/setup-node/releases>
- **First release:** a trusted publisher can only be added to a package that already exists. Publish `0.1.0` manually once (`npm login && pnpm publish`), then configure the trusted publisher (repo `simonwong/sili-bot`, workflow `release.yml`).
- **Package name:** `silibot` was rejected on first publish (2026-12-17) with `403 Package name too similar to existing package valibot`. npm's typosquatting guard blocks new unscoped names close to popular packages, and scoped names are exempt. `sili-bot` was accepted (first published 2026-12-17). It ships an extra `sili-bot` bin so `npx sili-bot init` resolves a command. The first manual publish went through npm staged publishing: the registry showed a `0.0.0-stage` placeholder as `latest` until the staged `0.1.0` was approved on npmjs.com.

## 4. Action versions in use (checked via GitHub releases API, 2026-12-17)

| Action | Latest release |
| --- | --- |
| `actions/checkout` | v7.0.1 |
| `actions/setup-node` | v7.2.0 |
| `pnpm/action-setup` | v6.1.1 |
| `changesets/action` | v2.2.0 |
| `@changesets/cli` (npm) | 3.2.0 |
