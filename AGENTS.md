# AGENTS.md

Guidance for coding agents working in this repository.

## What this is

A local browser and desktop UI for AI coding agents. Ships as a single `npx claude-react-web` binary serving the Hono API (port 3456) and the built React client; `desktop/` hosts the Electron app. Sessions run through a pluggable provider layer (`server/providers/`) with one registered provider, `native` — an in-process agent loop that talks directly to Anthropic Messages or OpenAI Chat Completions-compatible endpoints, with no CLI subprocess and no `@anthropic-ai/claude-agent-sdk` dependency. Multi-turn conversations, interrupts, model switches, and permission-mode changes all run in-process. The [native-only removal](.agents/notes/implemented/architecture/2026-11-30-native-only-provider-removal.md) records why the second provider went away; host-facing SDK-shaped types are vendored under `shared/sdk-shapes/` and are the app's own wire vocabulary.

## Commands

```bash
npm install
npm run dev         # tsx watch (server :3456) + vite (:5174, /api proxied)
npm run build       # client (vite -> dist/client) + server (esbuild -> dist/cli.mjs) concurrently
npm run typecheck   # all TS projects: app, node, desktop, browser/type tests, packages, plugins
npm run test        # vitest run
npm run lint        # eslint .
npm run verify      # typecheck + lint + agent-notes + i18n/installer gates + test + build
npm run start       # run the built dist/cli.mjs
npm run preview     # build + start
```

Defaults: state dir is `~/.claude-react-web`; credentials and profiles live in `<stateDir>/config.json` (or `--config <path>`), not Anthropic env vars. `authToken` is API-key/token based (no Anthropic OAuth); the CLI warns at startup when the active profile has no `authToken`. Server flags live in `server/cli/args.ts` (`--help` lists them).

`npm run typecheck` covers every tsconfig (app, node, desktop, browser/type tests, packages, plugins) — use it instead of individual `tsc` passes. Server tests run in Node; client tests run in **happy-dom** via `environmentMatchGlobs` in `vitest.config.ts` (first match wins, so the narrow `node` overrides precede `src/** → happy-dom`; jsdom opt-in is a file-local `// @vitest-environment jsdom` pragma, as in `store.test.ts`). `setupFiles` points at `src/test-setup.ts`, whose `afterEach(cleanup)` is required because `globals: false` disables RTL auto-cleanup; do not re-add per-file cleanup.

## Architecture map

Detailed architecture lives in `.agents/docs/`. Read the matching file BEFORE editing that area; each is the verbatim former section of this file.

| Area | Doc | Key entry points |
| --- | --- | --- |
| Session pool, pump, permissions, stuck-session GC | [server](.agents/docs/server.md) | `server/session-manager.ts`, `server/session-pump.ts`, `server/permission-broker.ts`, `server/session-health.ts` |
| Native provider (neutral core + host/wire adapters, prompt, media, tasks, worktree, hooks, persistence, compact) | [native-provider](.agents/docs/native-provider.md) | `server/providers/native/`, `server/providers/native-host-frame-adapter.ts` |
| WebSocket frames + REST routes | [ws-rest-protocol](.agents/docs/ws-rest-protocol.md) | `shared/ws-protocol.ts`, `server/ws.ts`, `server/routes/` |
| React client, session store, sync, single-session view + side panel | [client](.agents/docs/client.md) | `src/`, `src/hooks/useWsHub.ts`, `src/session-store/`, `src/side-panel/` |
| Git integration | [git](.agents/docs/git.md) | `server/git.ts`, `server/routes/git-write.ts` |
| Embedded terminal | [terminal](.agents/docs/terminal.md) | `server/terminal.ts`, `server/session-terminal.ts` |
| PDF preview | [pdf-preview](.agents/docs/pdf-preview.md) | `src/components/file-preview/PdfBody.tsx`, `src/utils/pdf-runtime.ts` |
| In-process tool servers, single-file build, logging | [tooling-build-logging](.agents/docs/tooling-build-logging.md) | `server/tool-servers/registry.ts`, `build.mjs`, `server/log.ts` |
| Conventions worth knowing (read before any non-trivial change) | [conventions](.agents/docs/conventions.md) | |
| Design language: material layers, surface roster, lenses, selection | [design-language](.agents/docs/design-language.md) | `src/styles/glass-v2.css`, `src/styles/design-language.registry.ts` |
| App plugins (Mods), bundled plugins, authoring SDKs | [plugins](.agents/docs/plugins.md) | `plugins/`, `server/app-plugins/`, `packages/`, `docs/plugin-api/` |

Core invariants (details in the docs above):

- One provider session handle per tab. `server/session-manager.ts` stays provider-agnostic (no provider-name comparisons; `server/providers/seam-neutrality.test.ts` pins this). Only `native` is registered.
- Native core speaks only the neutral vocabulary (`server/providers/native/vocabulary/`). SDK-shaped types are allowed only in the host adapter; `host-free.test.ts` and `vocabulary/neutrality.test.ts` enforce the boundary.
- One WebSocket per tab multiplexes all channels. Frame types are defined once in `shared/ws-protocol.ts`; `server/ws-protocol.ts` and `src/ws-types.ts` only bind generics.
- Ephemeral streams (prompt suggestions, task state, terminal) bypass the history ring. A new durable system frame must be added to `BROADCAST_SYSTEM_SUBTYPES` (`shared/transcript-format.ts`, re-exported by `server/history-utils.ts`), passed through history normalization, unhidden client-side, and given a render branch.
- The design language is material-only: glass on controls and floating surfaces, paper (same edge grammar, no frost) on chrome and transcript cards — transcript surfaces never take a `backdrop-filter`. A new surface is added to `src/styles/design-language.registry.ts`, styled in `glass-v2.css` (no skin exclusions; `material.css` overrides live under `[data-skin="material"]`), and named in `.agents/docs/design-language.md`; `src/styles/design-language.test.ts` fails if the three drift.

## Agent Notes

`.agents/notes/` holds durable decision records — the _why_, the alternatives that lost, and what a change knowingly gave up — for decisions code, tests, and docs cannot explain. Read notes on demand; directory-specific rules live in `.agents/notes/AGENTS.md`.

- Path-encoded layout: `.agents/notes/{proposed|implemented|rejected}/{feature|bug-fix|simplification|architecture|process|testing}/yyyy-mm-dd-topic-title.md`. The full contract is in `.agents/notes/README.md`.
- Write or update the owning note in the same change as the decision. Update an existing note rather than duplicating it, and search for superseded notes first; mechanical or local edits are exempt.
- `npm run verify:agent-notes` gates the structure (also part of `npm run verify`). Do not add an index file.
