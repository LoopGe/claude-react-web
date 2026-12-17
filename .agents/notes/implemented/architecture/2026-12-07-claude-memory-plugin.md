# Agent Note: Move the CLAUDE.md memory chain reader into a plugin

Status: implemented

## Problem

The native provider injects project memory into every turn's system prompt. The reader was host code: `server/providers/native-host-memory.ts`, wired through `server/compat/claude-compat.ts` (`createClaudeCompatMemoryReader`) into `NativeMemoryPort`. It read `<configDir>/CLAUDE.md`, then each ancestor directory's `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`, with worktree-origin resolution and a per-file cache.

That is Claude CLI compatibility, yet it lived in the host. Session import had already moved out: the bundled Claude compatibility plugin contributes `transcriptImporters` (originally `claude-adoption`; see [consolidate Claude compatibility plugins](2026-12-16-consolidate-claude-compat-plugins.md)) ([native-only removal](../../implemented/architecture/2026-11-30-native-only-provider-removal.md), [adopt on resume](../../implemented/feature/2026-11-30-native-adopt-on-resume.md)). The memory reader was the remaining Claude-specific piece in the host, and the host had no way to read the project's own convention, `AGENTS.md`, without hard-coding another name.

The reader's earlier shape is recorded in [native memory loading and behavior](../../implemented/feature/2026-11-27-native-memory-and-behavior.md) (the seventh host port). This note supersedes that note's memory-chain FILE SET; its port shape, worktree resolution and overlay still hold (its behavior guidance was later removed — see [Remove native behavior prompt sections](../simplification/2026-12-17-remove-native-behavior-sections.md)). [Native auto-memory](../../implemented/feature/2026-11-27-native-auto-memory.md) is a separate subsystem and is untouched.

## Decision

### Contribution point and permission

Plugin manifest v2 has a server-only contribution point `memorySources` (`shared/app-plugins/contributions.ts` `PluginMemorySourceContribution`: local slug `id`, `title`, optional `description`; qualified to `<pluginId>.<local>` by `resolvePluginContributions`). The validator requires `runtime.service` and the new permission `memory.files.read` (`shared/app-plugins/permissions.ts`); adding that permission on update is an escalation like any other.

The handler contract is `shared/memory-sources.ts`: `read({ cwd, dirs?, candidates?, maxSourceBytes? }, { signal })` returns `{ files: [{ path, scope: 'user' | 'project' | 'local', content }], isGitRepo?, unavailable? }` — the same shape as `NativeMemoryReadResult`, so the host passes a validated result straight through.

### Host side

- `ctx.memory.register(localId, handler)` (`server/app-plugins/runtime-v2/memory.ts`) accepts only declared ids, asserts `memory.files.read` at registration, and stores an `assertAllowed` that re-checks it before every read, so a revoked grant stops the next turn. Leases are released on deactivate; a registration from a captured `ctx` after teardown is refused by the pool's teardown guard.
- `MemorySourceRegistry` + `createHostMemoryPort` (`server/memory-sources/registry.ts`) is what `native-host-adapters.ts` installs as `NativeHostPorts.memory` (a test `deps.memory` override still wins). Per read it runs the built-in reader and every registered source concurrently. Each source is time-boxed at 3 s (the signal aborts, a late result is dropped), and its files are sanitized: an absolute path, a known scope and content within the configured `workspaceInstructions.maxSourceBytes` (default 1 MiB); a malformed file is dropped with one warning, while an over-cap file is reported as unavailable so the last visible instructions are kept. A throw, timeout or denial yields "no files". Merge order: built-in first, then sources in registration order, dedup by absolute path (first wins), then `user`-scope files moved to the front to keep the port's documented order. `isGitRepo` is the OR of every opinion.
- The built-in reader (`server/providers/native-host-memory.ts`) reads the fixed user-global roots (`<stateDir>/AGENTS.md`, `~/.agents/AGENTS.md`) and the configured project candidates (`AGENTS.md`, `AGENTS.local.md`) in each project ancestor (worktree-origin chain unchanged); it still has no Claude config dir. `server/compat/claude-compat.ts` no longer exports a memory reader.
- `host-free.test.ts` bans `server/memory-sources/registry` from the native core, like the other host service modules.

### The plugin

`plugins/claude-plugins/src/memory.ts` (registered by the combined `claude-plugins` plugin with permission `memory.files.read`, `onStartup`; originally the standalone `claude-memory.claude-react-web` plugin, later folded in by the [consolidation note](2026-12-16-consolidate-claude-compat-plugins.md)) contributes the `claude-md` source. Its reader is a host-import-free copy of the former chain: the user file `<CLAUDE_CONFIG_DIR or ~/.claude>/CLAUDE.md` (blank override = unset, resolved, NFC), then per directory `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` (`local` scope), with the same pointer-file worktree resolution, repo-relative dedup, mtime/size cache, host-configured `candidates` filter/order and `maxSourceBytes` cap (default 1 MiB). Its user file shares the user-global candidate/dedupe/rollback group with the built-in `<stateDir>/AGENTS.md` and `~/.agents/AGENTS.md` roots (distinct scope keys). Its `.git` marker probing follows the root-marker metadata rule (only `ENOENT`/`ENOTDIR` is absence; other stat/read errors throw, which the registry isolates as a failed source / `unavailableSources`). The former reader tests live in `plugins/claude-plugins/src/memory.test.ts`.

### Default install

`DEFAULT_INSTALLED_BUNDLED` (`server/app-plugins/app-plugin-manager.ts`) lists `claude-plugins`, and the marker `default-installed.json` records handled ids (`{ at, ids }`). An id is handled once installed or found present; uninstall therefore sticks, while an id added in a later release still gets one pass on an existing install. A marker without `ids` (written by earlier releases) counts as covering exactly `claude-adoption` and `git-panel`; `claude-adoption.claude-react-web` and `claude-memory.claude-react-web` are retired on boot ([consolidation note](2026-12-16-consolidate-claude-compat-plugins.md)).

## Alternatives considered

**Extend `claude-adoption` instead of a new plugin.** One fewer package, but it mixes transcript import with prompt injection. The two have different permissions and different failure effects: an import fault loses a session conversion, a memory fault changes every prompt. A separate plugin keeps each permission set small and lets a user keep one without the other.

**Leave the reader in the host and only add `AGENTS.md` to its candidate list.** This was the first, smaller change. It is cheap and reversible, but the host keeps a Claude-named compat module and no convention can be swapped without editing host code.

**Make the host reader configurable by a list of file names in settings.** Avoids a plugin API change. It cannot express per-convention scoping (`CLAUDE.local.md` as `local`, a user file under `CLAUDE_CONFIG_DIR`), and it leaves Claude naming in the host.

## Consequences

- The host no longer names `CLAUDE.md` in its memory path; Claude compatibility for memory is one removable plugin, matching transcript adoption.
- A user who disables the `memory` switch or uninstalls `claude-plugins` loses every `CLAUDE.md` file from the prompt, including `~/.claude/CLAUDE.md`. `AGENTS.md` keeps loading. Default install limits this to a deliberate choice; there is no in-chat notice when a `CLAUDE.md` exists but no source reads it.
- A slow or throwing plugin can delay turn start by at most the 3 s time box and cannot break it.
- `memorySources` and `memory.files.read` are a published plugin API surface (`packages/plugin-api`, `plugin-testkit`) and must stay stable.
- The plugin keeps its own copy of the config-dir and worktree logic; it can drift from the host's `claudeConfigDir()` and `AGENTS.md` reader. Both are pinned by their own tests.
- `remaining-events.test.ts` (InstructionsLoaded) now loads `CLAUDE.md` through the plugin's reader.

## Testing

`server/memory-sources/registry.test.ts` (merge, dedup, user-first, timeout abort, malformed/denied sources), `server/app-plugins/runtime-v2/memory.test.ts` (declared-only, permission at register and per read, leases), `server/providers/native-host-memory.test.ts` (AGENTS.md chain, CLAUDE.md names ignored), `plugins/claude-plugins/src/memory.test.ts` (the full former CLAUDE.md chain suite plus config-dir and registration), `shared/app-plugins/manifest-validator.test.ts` (resolution, permission and service requirements), `server/app-plugins/default-install.test.ts` (fresh install, legacy-marker upgrade, uninstall sticks), and `manager-integration.test.ts` (late `ctx.memory` registration refused).
