# CLAUDE.md

Project context for Claude Code and other agents. Keep this file focused on things that are **not** obvious from reading the repo — anything you can grep for in five seconds doesn't belong here.

Markdown in this repo is not manually wrapped. Write one paragraph per line and let the editor soft-wrap.

Human-facing text — code comments, dev-facing strings (test names, debug/console output), and any `.md` meant for human readers (readmes, `design.md`, `CONTRIBUTING.md`) — uses plain ASCII typography. No en/em dashes (– —; use `-`), ellipses (…; use `...`), arrows (→ ←; use `->` `<-`), multiplication signs (×; use `x` or `*`), true minuses (−), interpuncts (·), or math symbols with ASCII spellings (≈ ≤ ≥ ± ° π φ; write `~` `<=` `>=` `+/-` `deg` `pi` `phi`). Exceptions: UI strings rendered in the app (cramped space — `messages.ts`, key/gamepad labels, rendered docs pages like `.mdx`), character/glyph data (keyboard layouts, ATASCII tables, key-label assertions in tests), bundled third-party license texts, and proper names. Agent-facing files (this file, `.claude/**`) are exempt.

## Layout

- `packages/*` — publishable libraries. Built with tsdown, published to npm.
- `apps/*` — deployable applications (e.g. [apps/a8-web](apps/a8-web), the web emulator). Not published, and **not** degit starters — so unlike examples they depend on workspace packages with `workspace:*` directly (the `./version` rewrite is examples-only). Each is `private: true` and owns its own toolchain (a8-web builds with Vite, not tsdown). No `_template` scaffold — apps are bespoke; Renovate still keeps a private app's deps current without one.
- `a8apps/*` — Atari **guest** software (games, demos; eventually OneDOS): programs that run _inside_ the emulated machine, as opposed to `apps/*` which run on the host. Private workspace members like apps (`workspace:*` deps, bespoke toolchains), but the toolchain is spasm plus small Node build scripts, the artifact is an Atari image (`.xex`, ATR, cartridge), and tests exercise the built image (structurally, and eventually by booting it in the a8 core). Never published; no publint/tsdown.
- `examples/*` — consumers of the packages. Not published. Designed to be cloned standalone (e.g. via `degit`), so **dependencies on workspace packages must use real version pins, never `workspace:*`**. The `./version` script keeps those pins in sync with the latest package versions; pnpm still links them locally during dev because of `linkWorkspacePackages: true` in [pnpm-workspace.yaml](pnpm-workspace.yaml). (Today only `_template` lives here — no real examples yet.)
- `packages/_template/` and `examples/_template/` — scaffolds. They're real workspace members named `@sfotty-pie/template-package` and `@sfotty-pie/template-example` (both `private: true`) so Renovate keeps their deps current. Both `src/` files are stubs (a single `console.log`) — they don't import or export anything, on purpose: a real working consumer would break the moment the package's API changes. The example template still **declares** a dep on `@sfotty-pie/sfotty` (version-pinned like any example) so degit-cloned starters arrive with the dep wired up. Common scripts (`dev`/`build`/`test`/`conformance`) filter the templates out via `!@sfotty-pie/template-*` so they don't fan into normal work.

The root `readme.md` is its own file — an index of the package readmes plus the license/credits section — not a symlink. Keep its package list in sync when adding or removing a package.

A package may carry a `design.md` next to its `readme.md` documenting its inner workings — the approach and moving parts, for people working _on_ the package rather than _with_ it. Keep `readme.md` user-facing, `CONTRIBUTING.md` repo-scoped, and `design.md` package-internals-scoped. See [packages/sfotty/design.md](packages/sfotty/design.md) for the worked example; sfotty, spasm, a8, and the a8-web app all have one. Package readmes are quick-start only — no full API reference; defer details to the JSDoc on the exported types.

## Adding a new package

1. Copy `packages/_template` to `packages/<name>`.
2. In its `package.json`: rename `@sfotty-pie/template-package` to `@sfotty-pie/<name>`, drop `"private": true`, and update `description`/`keywords`/`repository`.
3. Resolve the `TODO:` placeholders in `readme.md` (heading and description paragraph).
4. `pnpm install` from the root.

`/new-package <name>` (Claude Code) does all of this in one step.

Do not start a new package by copying an existing one — `_template` is the canonical scaffold and stays current.

**Naming convention:** every package is scoped under `@sfotty-pie/`. Bare unscoped names are avoided because they're rarely available on npm. Don't introduce a bare-named package without a good reason.

## Stack invariants

These are deliberate. Don't change them without a reason.

- **ESM only.** No CJS output, no `"type": "commonjs"`. tsdown is configured for `format: ["esm"]` and `platform: "node"`.
- **Strict TS** with `nodenext` module resolution, `noUncheckedIndexedAccess`, and `noImplicitOverride`.
- **Relative imports use `.ts` extensions**, not `.js`. Lint enforces this; tsconfigs allow it via `allowImportingTsExtensions`. The point is that source runs natively under Node's TS support and Deno, no transpile step required.
- **No TS constructs that emit runtime code**, because that "runs natively, no transpile" model uses Node's strip-only type support, which rejects them: no `enum` (use a `const` object + a `type` alias), no constructor parameter properties (declare the field and assign in the body), no `namespace`. These pass `tsc` but throw `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` at runtime.
- **Tabs, 80 cols.** Markdown and `package.json` use 2-space indent (see [.oxfmtrc.json](.oxfmtrc.json)). Don't reformat with spaces.
- **Node**: published source in `packages/*/src/` targets the lowest `engines.node` major (every LTS plus every Current Node release that's still maintained upstream). Dev tooling, build configs, and scripts (e.g. `./version`, `tsdown.config.ts`) can assume the latest minor of the most recent LTS — features that landed in recent LTS minors are fair game there; Current-only features aren't. Off-limits inside `packages/*/src/`.
- **Oxlint config** comes from `@cyco130/oxlint-config/node`. Lint rules live there, not in-repo. Every rule is a warning; `--deny-warnings` is what makes them fail. The type-aware rules run on `oxlint-tsgolint`, which is a peer dependency of the config and not listed in `package.json`: pnpm installs it automatically. The web app is the one bespoke config ([apps/a8-web/oxlint.config.ts](apps/a8-web/oxlint.config.ts)): the `/react` flavor plus the opt-in `/ssr` rules (its landing and docs pages are prerendered) and `eslint-plugin-better-tailwindcss` loaded as an Oxlint JS plugin.
- **Oxfmt** formats everything, Tailwind class order included (`sortTailwindcss` in [.oxfmtrc.json](.oxfmtrc.json), pointed at the web app's stylesheet). Generator scripts that write committed `.ts` files format their output through oxfmt's `format()` API with the root config's style, so a build leaves the tree clean.
- **a8-web is a Bartok Pages app** with the Preact renderer, deployed as a static site. Read `apps/a8-web/node_modules/@bartokjs/pages/llms.txt` before you write or change a page or a layout. It lists how Bartok Pages differs from other frameworks, and every page of its docs. The pages are in `apps/a8-web/node_modules/@bartokjs/pages/docs`. See `apps/a8-web/node_modules/@bartokjs/preact/readme.md` for the hooks and the link component. `src/routes.gen.ts` and `src/routes.client.gen.ts` are generated from the files in `src/routes` and committed. Don't edit them. Vite writes them again when it starts and when the pages change. The server entry (only used in dev and while prerendering) is a Bartok app, built with the `bartokjs` package. Read `apps/a8-web/node_modules/bartokjs/llms.txt` before you write or change a route; its docs are in `apps/a8-web/node_modules/bartokjs/docs`.
- **TypeScript 7** (the native compiler) ships no JavaScript compiler API. Don't add tooling that imports `typescript` as a library (ts-morph, typedoc, api-extractor and the like).

## Commands

Run from the repo root unless noted.

- `pnpm dev` — watch-build all packages in parallel.
- `pnpm build` — build all packages.
- `pnpm test` — fast, single-platform checks: lint, typecheck, unit. Runs every script matching `test:*` (pnpm's `/^test:/` pattern syntax), so a new `test:foo` auto-joins the suite — no registry to update. This is the tier CI's `quality` job runs; pre-commit approximates it for staged `packages/*` TS files (typecheck + oxlint + related vitest) and just formats everything else.
- `pnpm conformance` — the slow, platform-independent conformance suites kept out of the fast `test` loop: CPU single-step tests (sfotty) and Acid800 (a8). Fans out to each package's `conformance` script; runs in CI and on demand. A future `e2e` tier (multi-OS/browser, the only genuinely platform-sensitive tests) will be the third bucket. Note: bare `pnpm ci` is pnpm's clean-install command — unrelated.
- `pnpm format` — Oxfmt write across the repo.

Inside a package, `pnpm test` similarly fans out to `test:unit` (vitest), `test:typecheck` (`tsc --noEmit`), `test:lint` (oxlint), and `test:package` (publint).

## Versioning and publishing

- `./version <semver-arg>` (e.g. `./version patch`, `./version 1.2.0`) bumps every package in `packages/*` and rewrites `examples/*` deps to drop the `workspace:` protocol so they pin to the new version. Run this from a clean tree — it edits `package.json` files and the lockfile.
- Don't hand-edit versions across packages.
- Publishing is wired up in [.github/workflows/publish.yml](.github/workflows/publish.yml).

## Tooling around the edges

- **husky + lint-staged** run on pre-commit, layered: the root config Oxfmt-formats everything staged, and each `packages/*` has its own `lint-staged.config.mjs` that additionally runs typecheck + oxlint + `vitest related` on staged TS files (the app has no per-package config, so its files only get Oxfmt). If a commit is being blocked, fix the underlying issue rather than bypassing the hook.
- **GitHub workflows** (`.github/workflows/`): `ci.yml` (quality + conformance jobs), `preview.yml` (per-PR Cloudflare preview deploys, cleaned up on close), `deploy.yml` (manual deploys — the only path to production on Cloudflare Pages), `cleanup.yml` (weekly prune of old production deployments), `publish.yml` (npm release).
- **Renovate** config lives at [.github/renovate.json](.github/renovate.json).
- **VSCode** recommended extensions and settings live in `.vscode/`.
- **AGENTS.md** is a symlink to this file — edit `CLAUDE.md` only.
