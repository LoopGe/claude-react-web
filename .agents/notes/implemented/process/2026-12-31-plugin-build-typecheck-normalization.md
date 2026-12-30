# Agent Note: Normalize bundled plugin build, typecheck, and SDK imports

Status: implemented

## Problem

The bundled App Plugins under `plugins/` shared a manifest/runtime contract
but their authoring setup was inconsistent:

- **Builds were hand-rolled and incomplete.** Five plugins carried their own
  esbuild scripts (`claude-plugins`, `computer-use`, `git-tools`, `memory`,
  `system-stats`), `quota-monitor` put an inline esbuild command in its
  `package.json`, and `dingtalk`, `feishu`, `tencent-meeting`, and `wecom`
  shipped committed `dist/service.mjs` with no build script at all. Root
  `npm run build` only copied `plugins/**/dist` through
  `scripts/copy-plugins.mjs`; nothing recompiled plugin source, so editing
  `src/` could leave stale committed bundles. `git-tools` also keeps a
  hand-written `dist/service.d.mts` beside its bundle.
- **Typecheck coverage stopped at three plugins.** `package.json` `typecheck`
  ran only `plugins/computer-use/tsconfig.json`,
  `plugins/memory/tsconfig.json`, and
  `local-plugins/android-trace/tsconfig.json`. `claude-plugins`, `git-tools`,
  `quota-monitor`, `system-stats`, and the connector plugins (`dingtalk`,
  `feishu`, `tencent-meeting`, `wecom`) had no typechecked source entry even
  though they shipped `.ts` source and tests.
- **SDK imports used two conventions.** `computer-use` and `android-trace`
  imported `@claude-react-web/plugin-api` / `/rpc` through per-plugin aliases;
  `memory` and `claude-plugins` imported host-internal
  `../../../packages/plugin-api/src/...` relative paths. The split made new
  plugin API work (such as the typed RPC contract in
  [the RPC contract record](../architecture/2026-12-29-plugin-rpc-contract.md))
  touch multiple alias setups and required host tsconfig work whenever a root
  test imported a plugin client.

## Decision

Normalize build, typecheck, and SDK imports for bundled plugins with no plugin
API or runtime behavior change.

### Shared build helper and dist-drift gate

`scripts/plugin-build.mjs` is the single esbuild definition for `plugins/*`:

- Scans `plugins/*/crw-plugin.json`, maps `runtime.service` / `runtime.client`
  to `src/service.ts` / `src/client.ts` by convention, and writes the declared
  `dist/*.mjs` outputs. A plugin with no `src/` file (`linear`, `notion`,
  `tencent-docs`, `translator`) is a static/prebuilt asset plugin: build skips
  it and `--check` only asserts its declared runtime files exist.
- Shared options: `bundle: true`, `format: 'esm'`, `sourcemap: false`,
  `legalComments: 'none'`; service targets `node20` with the same
  `createRequire(import.meta.url)` banner for every service bundle (needed by
  CJS dependencies in `memory`, `quota-monitor`, and `system-stats`; the
  import is aliased to `__crwCreateRequire` so bundled source that itself
  imports `createRequire`, such as `claude-plugins` through
  `server/win32-native.ts`, does not collide); client
  targets `es2022` for the browser; both SDK paths
  (`@claude-react-web/plugin-api` and `/rpc`) are aliased to
  `packages/plugin-api/src/{index,rpc}.ts` once in the helper.
- CLI: `node scripts/plugin-build.mjs` builds all source-backed bundled
  plugins; `node scripts/plugin-build.mjs <dir>...` builds selected directories;
  `--check` builds into a temp directory and byte-compares each bundle against
  the committed `dist/*.mjs` without touching the tree, failing with per-plugin
  drift details. Extra `dist/` assets (native helpers, wasm, `service.d.mts`)
  are left untouched and outside the byte check.
- Root scripts:
  - `npm run build:plugins` → `node scripts/plugin-build.mjs`
  - `npm run verify:plugin-dist` → `node scripts/plugin-build.mjs --check`
  - `verify:plugin-dist` is wired into `npm run verify` and runs as the
    `Plugin dist` step of the Ubuntu `verify` CI job.
- `plugins/computer-use/build.mjs` and `plugins/system-stats/build.mjs` are
  now thin wrappers calling `buildPlugin(root)` and keeping their prebuilt
  native-helper warnings. `plugins/memory/build.mjs`,
  `plugins/claude-plugins/build.mjs`, and `plugins/git-tools/build.mjs` were
  removed; `plugins/quota-monitor/package.json` now delegates to the shared
  helper. `local-plugins/android-trace` keeps its own build because it owns the
  vendored Perfetto `immer` alias, wasm copy, and shell checks (its `dist/` is
  gitignored).
- `scripts/copy-plugins.mjs` now also drops `build.mjs` and `tsconfig.json`
  from the packaged marketplace copy (runtime layout unchanged).

### Typecheck every plugin source tree

- Root `tsconfig.plugins.json` covers `plugins/*/src/**/*.ts` and
  `plugins/*/test/**/*.ts` with shared strict options, DOM+Node libs, and SDK
  paths (`plugin-api`, `plugin-api/rpc`, `plugin-client`, `plugin-testkit`).
  `npm run typecheck` runs it in place of the three per-plugin entries; the
  personal `local-plugins/android-trace` check stays separate.
- Every plugin with source now has a thin `tsconfig.json` extending
  `../../tsconfig.plugins.json` with a narrowed `include`:
  `claude-plugins`, `computer-use`, `memory`, `git-tools`, `quota-monitor`,
  `system-stats`, `dingtalk`, `feishu`, `tencent-meeting`, and `wecom`.
  Static plugins with no `src/` keep no tsconfig.
- Rollout surfaced latent test/source errors that were fixed mechanically:
  `git-tools` handler parameter typing under strict mode, `quota-monitor`
  unused imports/parameters and missing `HttpResult` type import,
  `system-stats` unused test import, `memory` test helper typings, and
  `claude-plugins` test typings/casts around the unknown-event transcript
  proposal contract.

### One SDK import convention

- All plugin source imports use package specifiers:
  `plugins/memory/src/*` and `plugins/claude-plugins/src/*` were converted from
  `../../../packages/plugin-api/src/...` relative imports to
  `@claude-react-web/plugin-api` and `@claude-react-web/plugin-api/rpc`.
- Root `tsconfig.json` and `tsconfig.node.json` now map the SDK paths too.
  `tsconfig.node.json` maps bare `@claude-react-web/plugin-api` to
  `packages/plugin-api/src/types.ts` (the DOM-free type surface) because the
  node host compiles `plugins/memory/src/service.ts` through an integration
  test and the package index pulls DOM-dependent client types; `plugin-api/rpc`
  maps to `src/rpc.ts`. Root `tsconfig.json`, `tsconfig.plugins.json`, and
  `tsconfig.packages.json` keep the full SDK surface.
- Per-plugin build aliases were removed in favor of the shared helper; the
  existing `vitest.config.ts` SDK aliases remain the test resolver.

## Alternatives considered

- **Keep per-plugin `build.mjs` files and only add missing ones.** Less central
  code, but duplicates esbuild options/aliases and leaves no single place for
  the drift check or future SDK changes. Rejected.
- **Compile plugins as part of root `npm run build`.** Would slow every host
  build and change the prebuilt-runtime model; the host still must not build a
  plugin at install/activation. Separate `build:plugins` and
  `verify:plugin-dist` keep builds explicit and CI-checkable. Rejected.
- **Skip dist comparison and rely on tests/typecheck only.** Tests import plugin
  source through Vite aliases, not committed `dist/*.mjs`; stale bundles would
  still ship. Rejected.
- **One shared tsconfig with no per-plugin configs.** Editors would not
  associate files inside a plugin folder with `tsconfig.plugins.json`.
  Thin extending configs keep script and editor coverage. Rejected.
- **Split service/client tsconfigs per plugin for Node vs DOM libs.** More
  isolation, but doubles config files; existing `computer-use` already used
  one DOM+Node project for source+tests. Deferred until a real boundary bug
  motivates it.

## Consequences

- `npm run build:plugins` deterministically rebuilds every source-backed
  bundled plugin; `npm run verify:plugin-dist` catches source/dist drift and is
  part of `npm run verify`. Committed `dist/*.mjs` changed for all rebuilt
  plugins (uniform service banner and updated source), including previously
  unbuilt connector service bundles; extra dist assets (`win-x64/`, wasm,
  `service.d.mts`) were untouched.
- All bundled plugin `src/` and tests are now typechecked by one root project;
  the three previously covered plugins no longer need separate typecheck
  entries. `tsconfig.node.json` needs the DOM-free SDK mapping (documented
  above), so adding DOM-dependent SDK imports to server-compiled plugin code
  will fail there as intended.
- `local-plugins/android-trace` remains independent (`immer`/wasm build and
  its own tsconfig); it is not part of the bundled-dist gate because its
  `dist/` is gitignored.
- The helper's `.mjs` byte comparison assumes the repo-pinned esbuild version
  and stable output; a future esbuild upgrade may require regenerating
  committed bundles (`npm run build:plugins`) before the check passes.

## Related

- [Typed plugin RPC contracts](../architecture/2026-12-29-plugin-rpc-contract.md) —
  motivation for normalizing SDK `@claude-react-web/plugin-api/rpc` imports.
- [Claude marketplace cross-process lock](../architecture/2026-12-14-claude-marketplace-cross-process-lock.md) —
  updated rebuild instruction now uses `npm run build:plugins`.
