# Agent Note: Create-plugin entry on the Extensions page

Status: implemented

## Problem

Authoring an App Plugin required knowing the manifest-v2 and runtime contracts and creating the files by hand. The Extensions page could install, enable and configure plugins, but had no entry point for making one. Meanwhile the automation flow already proved a low-cost pattern for a page-initiated agent task: a page button opens a fresh session with a builtin slash command and an example request prefilled in the composer. A generated plugin also needs the authoring corpus and a way to validate, install and inspect it without the user hunting for docs or manually re-entering the directory path.

## Decision

The Extensions page header gains a `Create plugin` button. Clicking it creates a default session through `handleCreateDefaultSession` with a one-shot composer draft `/create-plugin <example>` (the example selected but the command kept), the same mechanism `/automation` uses.

`/create-plugin` is a builtin prompt-template command in `server/providers/native/commands.ts`. Its body carries the manifest-v2 shape (with `engines.claudeReactWeb` / `engines.pluginApi` interpolated from the running host version and `HOST_PLUGIN_API_VERSION`), the minimal runtime contract, and points at the `plugin-dev-tools` MCP server. Because `@claude-react-web/plugin-api` is not published to npm, generated plugins are dependency-free ESM using the host-provided `ctx.tools.z` / `ctx.tools.defineTool`. The bundled authoring docs include `docs/plugin-api/zero-dependency.md` (raw `activate(ctx)` contract, SDK-helper translation table, limitations); the `/create-plugin` prompt, `plugin_dev_docs` description, and the `create-plugin` scaffold all point at that contract, and the scaffold now writes only `crw-plugin.json` + `dist/service.mjs` + README with no npm/build step.

A first-party in-process MCP server `plugin-dev-tools` (`server/sdk-tools/plugin-dev-tools.ts`) is registered after the AppPluginManager initializes with `defaultEnabled: false`. It is lazily enabled for a session when that session sends a `/create-plugin` command (`SessionTurnController` notifies the host through `onSlashInvocation`; `SessionManager` maps `create-plugin → plugin-dev-tools` and `automation → automation-tools` and calls `SessionMcpManager.setFirstPartyTool(..., { stampNames: false })` before dispatch), so other sessions carry none of its tool schemas. It exposes four tools:

- `plugin_dev_docs` lists or reads the bundled authoring docs. `scripts/copy-plugin-docs.mjs` copies `docs/plugin-api/*.md` and `schemas/app-plugin-v2.json` to `dist/plugin-docs/` in both the npm and desktop builds; source runs resolve the repository files.
- `plugin_dev_validate` checks `crw-plugin.json` with the real host version/node major and verifies that declared `runtime.service` / `runtime.client` files exist as non-empty files whose realpath stays inside the plugin directory. It never executes plugin code, and any path argument must resolve inside the session workspace.
- `plugin_dev_install` validates first, then asks for explicit user approval through `ctx.dialogs.approve` with the plugin id/version, directory and declared permissions plus an in-process trust warning. Only `approved` proceeds; `denied`, `cancelled` and `unavailable` install nothing. It installs the local directory with `store: false` (dev-linked, the same default as the Extensions local-directory flow), enables it unless `enable: false`, and returns the runtime state / `lastError`.
- `plugin_dev_status` returns runtime state, `lastError`, source mode, permissions and tool-server/command ids for dev-linked plugins (or one explicit id), so the creating session can iterate.

Installing remains a user decision: the normal tool permission prompt and the explicit approval dialog both stand in front of `manager.install`. Public docs lists/entries are capped (64 KiB per doc) so reading a full document cannot blow up the context.

## Alternatives considered

**A structured create-plugin form on the Extensions page.** Rejected: manifest fields, permissions and contribution points are too varied to model as a fixed form, and the result would still need free-text intent. The chat session can ask follow-up questions and iterate on the generated files.

**An in-page generator that writes files directly.** Rejected: the host would need its own plugin-authoring code path and validation/rollback surface, duplicating what the agent's file tools already do, while installing generated code in-process remains a user decision.

**Keeping the v1 prompt-only contract without tools.** Rejected after v1: the prompt had to inline a minimal manifest/runtime summary, the model could not read `docs/plugin-api` from the user's workspace, and the user had to manually install and diagnose the result. Bundling the docs and adding validate/install/status tools closes that loop without a new UI surface.

**Auto-installing the generated plugin or skipping the approval dialog.** Rejected: plugin server code runs in-process with host trust (model B). The ordinary tool permission prompt does not display declared permissions, so the dedicated approval dialog is the trust gate; non-interactive sessions (where no dialog answerer exists) are refused rather than auto-approved.

**Default-enabling plugin-dev-tools in every session.** Rejected after the first iteration: it added four tool schemas to every session's context. The server is now opt-in (`defaultEnabled: false`) and enabled per session when `/create-plugin` is sent; sessions that never use the command never carry the tools. `automation-tools` follows the same lazy pattern for `/automation`.

## Consequences

- The entry point reuses the automation draft pipeline with no new routes, storage or dependencies.
- Generated plugins are intentionally limited to dependency-free server-side plugins until the plugin SDK is published; UI panels and connectors can now be authored against the bundled docs but still need their own prebuilt client bundles.
- The prompt and docs specify `.crw-plugins/` inside the session's default working directory, so generated source can appear in the user's project (hidden directory, not tracked by default).
- `plugin-dev-tools` is off by default; sending `/create-plugin` persists a per-session `firstPartyTools` override so the tools load before that turn's provider request and stay available for later turns. Users can still enable or disable it globally or per session through the existing tool-server settings.
- The bundled docs copy is a build output, so edits to `docs/plugin-api` reach shipped hosts only after a rebuild; tests pin listing/reading and the build copies both the docs and schema.
- Adding `/create-plugin` extends the builtin slash catalog for every session, so any test or surface that lists builtin commands includes it automatically.
