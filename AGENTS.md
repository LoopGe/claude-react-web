# AGENTS.md

This file provides guidance to coding agents working with the code in this repository.

## What this is

A local browser UI for the Anthropic API. Ships as a single `npx claude-react-web` binary that serves both the Hono API (port 3456) and the built React client. Sessions are backed by a pluggable **provider** layer (`server/providers/`) with ONE registered provider: `native`, an in-process agent loop that talks to the Anthropic Messages API directly — no CLI subprocess and no `@anthropic-ai/claude-agent-sdk` dependency. Multi-turn conversations, interrupts, model switches, and permission-mode changes all run in-process. The [native-only removal](.agents/notes/implemented/architecture/2026-11-30-native-only-provider-removal.md) records why the second provider went away; the host's SDK-shaped types are vendored under `shared/sdk-shapes/` and are the app's own wire format.

## Commands

```bash
npm install
npm run dev         # concurrently: tsx watch (server :3456) + vite (:5174, /api proxied)
npm run build       # build:client (vite → dist/client) then build:server (esbuild → dist/cli.mjs)
npm run typecheck   # tsc --noEmit across the app, node, desktop, browser-test, type-test and packages configs
npm run test        # vitest run (server unit tests + client hook tests)
npm run lint        # eslint .
npm run start       # run the built dist/cli.mjs directly
npm run preview     # build + start
```

Launch env: Anthropic credentials live in `~/.claude-react-web/config.json` (`authToken` / `baseUrl`), not env vars — `server/config.ts` reads no `process.env`; the native provider reads them per request. Authentication is API-key only (no OAuth). The CLI warns at startup if `authToken` is unset. CLI flags: `-p/--port`, `--host`, `--token` (web access token; auto-generated on non-loopback host), `-o/--open` / `--no-open`, `--cwd`, `--model`, `--state-dir`.

Two tsconfigs exist because the browser (`src/`) and Node (`server/`, `build.mjs`, `vite.config.ts`) have different `lib`/`types` needs; always run both when typechecking. `tsconfig.packages.json` is a separate pass that typechecks the authoring SDK packages under `packages/` (they sit outside the app's `src`/`shared`/`server` roots and resolve each other by package name through `paths`); it is part of `npm run typecheck`. Server tests run in Node; client tests run with **happy-dom** via `environmentMatchGlobs` in `vitest.config.ts` — first-match-wins, so the narrow `node` overrides (pure-logic `src/utils`, session-store reducers, styles, …) precede the broad `src/** → happy-dom` rule, and a file that needs jsdom's higher fidelity opts back in with a file-local `// @vitest-environment jsdom` pragma (`store.test.ts` does, for localStorage quota semantics). happy-dom over jsdom was measured, not adopted on reputation — the config comment carries the numbers. `setupFiles` points at `src/test-setup.ts`, which registers `afterEach(cleanup)` — `globals: false` means @testing-library/react's own auto-cleanup never self-registers, so without it every `render()` stays mounted past its test and an unmount-cancelled timer can fire inside vitest's DOM teardown (`ReferenceError: window is not defined`, exit 1 with all assertions green). Don't re-add per-file `afterEach(cleanup)`.

## Architecture map

Detailed architecture lives in `.agents/docs/`. Read the matching file BEFORE editing that area; each is the verbatim former section of this file.

| Area | Doc | Key entry points |
| --- | --- | --- |
| Session pool, pump, permissions, stuck-session GC | [server](.agents/docs/server.md) | `server/session-manager.ts`, `server/session-pump.ts`, `server/permission-broker.ts`, `server/session-health.ts` |
| Native provider (neutral core + host/wire adapters, prompt, media, tasks, worktree, hooks, persistence, compact) | [native-provider](.agents/docs/native-provider.md) | `server/providers/native/`, `server/providers/native-host-frame-adapter.ts` |
| WebSocket frames + REST routes | [ws-rest-protocol](.agents/docs/ws-rest-protocol.md) | `shared/ws-protocol.ts`, `server/ws.ts`, `server/routes/` |
| React client, session store, sync, single-session view + side panel | [client](.agents/docs/client.md) | `src/`, `src/hooks/useWsHub.ts`, `src/session-store/`, `src/side-panel/` |
| Git integration | [git](.agents/docs/git.md) | `server/routes/git-write.ts` |
| Embedded terminal | [terminal](.agents/docs/terminal.md) | terminal channel frames |
| PDF preview | [pdf-preview](.agents/docs/pdf-preview.md) | |
| In-process tool servers, single-file build, logging | [tooling-build-logging](.agents/docs/tooling-build-logging.md) | `build.mjs`, `dist/cli.mjs` |
| Conventions worth knowing (read before any non-trivial change) | [conventions](.agents/docs/conventions.md) | |
| Design language: material layers, surface roster, lenses, selection | [design-language](.agents/docs/design-language.md) | `src/styles/glass-v2.css`, `src/styles/design-language.registry.ts` |
| App plugins (Mods), `plugins/` | [plugins](.agents/docs/plugins.md) | `plugins/`, `app-plugins-marketplace.json` |

Core invariants (details in the docs above):

- One provider session handle per tab. `session-manager.ts` stays provider-agnostic (no provider-name comparisons). Only `native` is registered.
- Native core speaks only the neutral vocabulary (`server/providers/native/vocabulary/`). SDK-shaped types are allowed only in the host adapter; the structural tests in `neutrality.test.ts` and `host-free.test.ts` enforce this.
- One WebSocket per tab multiplexes all channels. Frame types are defined once in `shared/ws-protocol.ts`; `server/ws-protocol.ts` and `src/ws-types.ts` only bind generics.
- Ephemeral streams (prompt suggestions, task state, terminal) bypass the history ring. A new durable system frame must be added to `BROADCAST_SYSTEM_SUBTYPES` (`server/history-utils.ts`) plus the client unhide and render branch.
- The design language is material-only: glass on controls and floating surfaces, paper (the same edge grammar, no frost) on chrome and transcript cards — transcript surfaces never take a `backdrop-filter`. A new surface is added to `src/styles/design-language.registry.ts`, styled in `glass-v2.css` with the three skin exclusions, and named in `.agents/docs/design-language.md`; `design-language.test.ts` fails if the three drift.

## Agent Notes

`.agents/notes/` holds durable decision records — the _why_, the alternatives that lost, and what a change knowingly gave up — for decisions code, tests, and docs cannot explain. Agents do not discover this directory automatically; treat `AGENTS.md` as the entry point and read notes on demand.

- Path-encoded layout: `.agents/notes/{proposed|implemented|rejected}/{feature|bug-fix|simplification|architecture|process|testing}/yyyy-mm-dd-topic-title.md`. The full contract is in `.agents/notes/README.md`.
- Write or update the owning note in the same change as the decision. Update an existing note rather than duplicating it, and search for superseded notes first; mechanical or local edits are exempt.
- `npm run verify:agent-notes` gates the structure (also part of `npm run verify`). Do not add an index file.
