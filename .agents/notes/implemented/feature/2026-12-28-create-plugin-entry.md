# Agent Note: Create-plugin entry on the Extensions page

Status: implemented

## Problem

Authoring an App Plugin required knowing the manifest-v2 and runtime contracts and creating the files by hand. The Extensions page could install, enable and configure plugins, but had no entry point for making one. Meanwhile the automation flow already proved a low-cost pattern for a page-initiated agent task: a page button opens a fresh session with a builtin slash command and an example request prefilled in the composer.

## Decision

The Extensions page header gains a `Create plugin` button. Clicking it creates a default session through `handleCreateDefaultSession` with a one-shot composer draft `/create-plugin <example>` (the example selected but the command kept), the same mechanism `/automation` uses.

`/create-plugin` is a builtin prompt-template command in `server/providers/native/commands.ts`. Its body carries a self-contained v1 authoring brief: the plugin directory convention `.crw-plugins/<plugin-id>/`, a manifest-v2 example whose `engines.claudeReactWeb` / `engines.pluginApi` ranges are interpolated from the running host version and `HOST_PLUGIN_API_VERSION`, and the minimal runtime contract. Because `@claude-react-web/plugin-api` is not published to npm, the brief tells the model to write dependency-free ESM using the host-provided `ctx.tools.z` / `ctx.tools.defineTool`, and to register a tool provider declared in `contributes.toolServers`.

Installing stays a user action. The prompt asks the model to validate the files, print the directory path, and point the user at Extensions → Add plugin → Local directory; it never installs or enables the plugin itself. Complex authoring surfaces (client panels, connectors, API discovery, automated install) are deferred to a later iteration.

## Alternatives considered

**A structured create-plugin form on the Extensions page.** Rejected for v1: manifest fields, permissions and contribution points are too varied to model as a fixed form, and the result would still need free-text intent. The chat session can ask follow-up questions and iterate on the generated files.

**An in-page generator that writes files directly.** Rejected: the host would need its own plugin-authoring code path and validation/rollback surface, duplicating what the agent's file tools already do, while installing generated code in-process remains a user decision.

**A dedicated plugin-authoring tool server and bundled skill in v1.** Rejected as premature: it adds a new first-party tool surface and documentation packaging before the entry point has been validated. The template body covers the simple tool-provider case; the tool server and runtime API discovery can follow if generated plugins need more guidance.

**Auto-installing the generated plugin.** Rejected: plugin server code runs in-process with host trust (model B), so installation must remain an explicit Extensions-page action where declared permissions are visible.

## Consequences

- The entry point reuses the automation draft pipeline with no new routes, storage or dependencies.
- Generated plugins are intentionally limited to dependency-free server-side plugins until the plugin SDK is published; UI panels and connectors need a follow-up.
- The prompt example is written into `.crw-plugins/` inside the session's default working directory, so generated source can appear in the user's project (hidden directory, not tracked by default).
- Adding `/create-plugin` extends the builtin slash catalog for every session, so any test or surface that lists builtin commands includes it automatically.
