# Changelog

All notable changes to `claude-react-web` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Desktop crash forensics** — the Electron desktop host now writes synchronous `[desktop]` death and lifecycle records (uncaught exceptions, quit paths with their source, renderer/child-process exits, hangs, suspend/resume) to the daily log, keeps a run breadcrumb so the next boot reports an unclean previous run, and collects local crashpad minidumps under `CrashDumps` (newest 20 kept).
- **Process sandbox** — model-initiated shell commands are confined to file writes inside the session working directory, additional directories and the platform temp area: PowerShell via the Windows ACL restricted-token runner (partial enforcement; Bash and Monitor stay unrestricted on Windows), Bash/Monitor via bwrap or the Landlock launcher on Linux, and Seatbelt (`sandbox-exec`) on macOS. A host with no usable backend fails closed (`SANDBOX_UNAVAILABLE`).
- **Animation speed: Off** — a fourth Theme preset that suppresses decorative motion app-wide (CSS transitions/animations, framer-motion dialogs and popovers, FLIP/reveal/WAAPI) while load-bearing progress indicators keep moving. Honors the OS reduced-motion preference as before; the OS setting still wins.
- **Hover a message for its timestamp** — hovering a user or assistant card reveals its full date and time in a tooltip. Works on live and disk-restored messages alike; cards without a stamped time (streaming drafts, sending bubbles) show nothing.
- **Create plugin from the Extensions page** — the page header's Create plugin button opens a new session prefilled with `/create-plugin` and an example request; describing what the plugin should do produces a manifest-v2 plugin under `.crw-plugins/`, ready to install from a local directory.
- **Plugin development tools** — a new built-in `plugin-dev-tools` MCP server gives sessions the bundled App Plugin authoring docs (`plugin_dev_docs`), manifest and runtime-file validation (`plugin_dev_validate`), an approval-gated dev-linked local install (`plugin_dev_install`), and runtime status including activation errors (`plugin_dev_status`). `/create-plugin` uses these tools to validate and install the generated plugin after the user approves its declared permissions.

### Changed

- **Dependency-free plugin scaffold and authoring guide** — `create-plugin` now writes a plain ESM plugin (`crw-plugin.json`, `dist/service.mjs`, README) with no npm dependencies or build step, and the bundled authoring docs gain a `zero-dependency` guide explaining the raw `activate(ctx)` contract and how to translate the unpublished `@claude-react-web/plugin-api` examples; `/create-plugin` and `plugin_dev_docs` point at it first.
- **Lazy tool servers for `/automation` and `/create-plugin`** — `automation-tools` and `plugin-dev-tools` are no longer injected into every session by default. Sending `/automation` or `/create-plugin` enables the matching server for that session on demand (and keeps it enabled for later turns); sessions that never use those commands no longer carry their tool schemas. Both servers can still be enabled globally or per session in the tool-server settings.
- **Process sandbox on by default** — `sandbox.mode` now defaults to `workspace-write` on every platform (previously `off`). Turn it off in Global Settings → Server → Process sandbox, or set `sandbox: { "mode": "off" }` in `config.json`. On Windows, remove the standing workspace-repository ACE with `claude-react-web sandbox cleanup <dir>`.

### Removed

- **Streaming-preview setting** — the `Render live text inline in the transcript` appearance switch (config key `streamingRenderMode`) is gone. Live reply text always grows in place as a message card inside the transcript; the floating-bubble (`overlay`) render path is retired. A `config.json` that still carries the key boots normally — the key is ignored.
- **Message-card headers** — the `Show message card headers` switch (config key `showMessageHeaders`, global and per-session) and the header row it gated are gone. User/assistant cards no longer render the role label, inline timestamp, delivery-status chips (sending/queued/injecting/injected/processing), or assistant error badge; the timestamp moved to card hover. The sending/queued card dimming and the delivery-status data model are unchanged. A stale `showMessageHeaders` key in `config.json` or a persisted session is ignored.
- **Model groups** — the per-profile model-group bundles (`modelGroups`, the Opus/Sonnet/Haiku tier slots) and the session group pin (`modelGroupId`) are gone, along with the group picker rows, the Profiles settings group editor, and `POST /sessions/:id/model-group`. The Claude provider still sets the four tier env vars, now always collapsed to the session model; aux calls (recap / commit message / classifier) fall back to the session model. Session-group sidebar grouping is unaffected. A legacy `modelGroups` key in `config.json` or a persisted `modelGroupId` is ignored on load.

### Fixed

- **Native turn footers report real numbers** — native turns now carry a wall-clock `duration_ms` (previously hardcoded to `0ms` for every turn), and an interrupted native turn reports its completed round count and that turn's partial usage instead of the fabricated `0 turns · 0 ms` (which also leaked the previous turn's usage). Interrupts now carry the SDK `terminal_reason` (`aborted_streaming` / `aborted_tools`) and completed turns `completed`, so the transcript renders the interrupted (`!`) marker instead of a green `ok`.

## [0.8.0] — 2026-11-07

A large `0.x` minor release on top of `0.7.3`: daemon auto-start, mid-turn
steering, per-session worktree isolation, per-turn file snapshots with offline
rewind, remote skill installs, structured file attachments, the Uploads
Manager, an Electron desktop host, keep-alive panels and a rebuilt
seq-windowed transcript.

### Added

- **Daemon / auto-start** — supervisor with heartbeat, backoff restarts and Windows/macOS/Linux adapters.
- **Mid-turn steering** — sends while the agent works are injected into the running turn.
- **Worktree isolation** — opt-in per-session git worktrees with a full resume/clear/fork/delete lifecycle.
- **Per-turn file changes** — snapshot sidecar, changed-files card, diff review and offline rewind.
- **Skills** — remote search/install from skills.sh and GitHub, plus update checks.
- **Uploads Manager** — unified upload store and dialog with progress and previews.
- **File attachments** — non-image files upload as composer chips and travel as structured file blocks (≤20 per message), rendering the same chip from live and disk transcripts.
- **Desktop host** — Electron app, custom titlebar, desktop menus and web-build import.
- **Keep-alive panels** — session switches preserve scroll, Virtuoso and WS subscriptions.
- **Streaming** — overlay/inline modes, left-to-right reveal and in-place draft cards.
- **Appearance** — brutalist theme, transparency toggle and animation speed.
- **Navigation** — header nav strip, header-tab status and floating composer dock.
- **Tasks** — TaskList/Monitor panels, persisted task results and notification folding.
- **Turn review** — full-file turn diff and per-turn change review.
- **Other** — MCP Apps, `HoverPopover`, image lightbox, markdown preview, `/handoff`, permanent delete.

### Changed

- SDK `0.3.311` with the bundled native binary pinned.
- **Transcript rebuilt on a seq-windowed store. Breaking:** WS replay/`sinceUuid`, the IDB cache and uuid merge are retired.
- `maxOutputTokens` defaults to `128000`.
- **`CLAUDE_CONFIG_DIR` applies end to end. Breaking:** per-session overrides are rejected with a 400.
- First-party git MCP renamed `apptools` → `git-tools`.
- `api_retry` renders in the WorkingBubble; session titles are truncated and AI auto-title is dropped.
- Settings gain two-level tabs; composer controls and image intake are unified; icons move to `lucide-react`.
- New `--config`, `--dev`/`--no-dev` and `daemon` CLI surfaces.

### Removed

- Per-session accent colour, the Waiting banner's dismiss ✕, composer attachment chips, the drag-to-pin threshold and AI auto-titles.

### Fixed

- The context bar updates immediately after a manual `/compact`.
- Auxiliary calls use the invoking session's profile and aux model; no hardcoded Claude model reaches third-party gateways.
- Per-session UI overrides and the plugin subset survive `/clear`, `/compact` and Restart.
- Windows: no `.cmd` shim spawns, long-path handling and UTF-8 upload names.
- WebSocket connections self-heal when wedged; replay ordering and channel liveness are explicit.

### Performance

- Transcript re-renders are isolated at the leaves; markdown trees are cached and search indexes build only during a search.

## [0.7.1] — 2026-09-02

A focused patch release on top of `0.7.0` — **59 commits**. Headline work is
the **first-party tool registry** (with an in-process **git MCP server**), a new
**Uploads Manager**, one-shot **structured output** and **`/compact`**, a
**Quota Monitor** plugin, per-session **command sandboxing**, and `Stop`-now-
withdraws-queued-messages interrupt behavior. SDK bumped to `0.3.252`.

### Added

- **First-party tool registry** — app-tools are generalized into a manageable
  tool system; a bundled in-process **git MCP server** exposes first-party git
  tools, with a tools list + card UI aligned with MCP servers and a global
  defaults UI (new-session checkboxes + create-time overrides).
- **Uploads Manager** — server-side upload registry store + list/delete routes
  wired through the app/API router and CLI boot; a client dialog with stats,
  filter, copy-path, delete, and clean-missing actions.
- **Quota Monitor plugin** — multi-platform quota adapters; the next quota reset
  is shown in the widget and command footer.
- **One-shot structured output** — SDK `outputFormat` / JSON-schema.
- **One-shot manual `/compact`** — summarize + continue in a fresh session.
- **Read-only file viewer** — session `readFile` surfaces file contents
  read-only.
- **Per-session command sandbox** — command-execution sandbox setting.
- **Interrupt** — `Stop` now withdraws queued messages (interrupt
  `cancelQueued`).
- **Thinking display control** — summarized / omitted end-to-end.
- **Rewind** — surface `skippedLinks` in the rewind receipt.
- **Tasks** — propagate the SDK 0.3.247 ambient task flag; re-enable todo/task
  tools via `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`.

### Changed

- Upgrade `@anthropic-ai/claude-agent-sdk` to `0.3.252`.
- **Git panel** — redesigned overlay UI, click-to-select rows, focus-on-open,
  tooltip sizing, and a header chip that no longer stretches the panel header.
- **Profiles** — profile edits propagate to model-option consumers; collapsible
  accordion; consolidated design tokens (font-size / z-index / motion /
  spacing).
- **Streaming** — finalized assistant text is clipped from the StreamingFooter
  during the turn; tool results animate in with a fade/rise/expand.
- **Sidebar** — group headers join card runs, hover dropped, focus halo fixed.
- **App plugins** — replay cached widget payloads in the connection snapshot;
  the marketplace shows its checked-out branch, resolved once at clone/refresh.

### Fixed

- Provider control-op failures now surface as semantic `502`s.
- App-plugin network broker lookup no longer breaks on Node 22 Happy Eyeballs.
- The plugin marketplace excludes build-time noise and plugin-local
  `package.json`.
- The background dedup guard re-arms after StrictMode simulated unmount;
  shutdown exits are no longer misrecorded as crashes and stale crashed state
  heals at boot.
- `read-file` accepts any OS-absolute path; slash-picker Enter/Tab confirms the
  highlighted command.
- Thinking display: absent display keeps the current mode; explicit
  `clearDisplay` resets.
- Empty state is centered when deep-link session ids are stale.

## [0.7.0] — 2026-08-31

The largest release yet — **346 commits** since `0.6.0`. Headline work is the
**App Plugin (Mod) framework** with a bundled marketplace, a **provider
profiles** system, **model-group tier routing**, the full **background-tasks**
pipeline, **prompt suggestions**, **file-checkpoint rewind**, per-session
**extended thinking**, a **Usage** tab with authenticated account info, **live
code-block streaming**, and a hard pass on **crash recovery** and **a11y**.

### Highlights

- **App Plugins (Mods)** — a full extension framework for the app shell:
  declarative `crw-plugin.json` manifests, a trusted per-plugin Node subprocess
  over JSON-RPC/stdio, declarative menus/commands/settings/widgets, a
  GitHub-based **marketplace** plus a bundled official catalog seeded on first
  launch, one-click install/update-all, and three first-party plugins:
  **Translator** (right-click → LLM translate), **Idle auto-compact**, and the
  **System Stats** widget (live CPU/GPU/memory/disk in the bottom-left corner).
  A `@claude-react-web/plugin-api` SDK and WS `app-plugin-event` frames bridge
  plugin events into the UI.
- **Provider profiles** — per-session profile dropdown + profile-aware model
  picker; the old API/Models/Model Groups tabs are replaced by a Profiles tab,
  with a top-bar active-profile quick switcher. Legacy `config.json` migrates
  into profiles automatically.
- **Model groups tier routing** — `modelGroups` config with tier-aware env
  routing, a Model Groups management tab, and per-session group switching;
  malformed or missing tiers fall back gracefully.
- **Background tasks** — the full background-tasks pipeline: Ctrl+B
  foreground→background, per-card "background" buttons on running tool cards, a
  composer Send/Interrupt morph, task count in the WorkingBubble, and
  `agentProgressSummaries` feeding per-task progress.
- **Prompt suggestions** — the SDK's predicted next-user-prompt is shown as a
  composer placeholder (Tab to fill), cleared on send.
- **File-checkpoint rewind** — right-click a user message → "Rewind files to
  this message", with a dry-run diff preview (SDK `rewindFiles`).
- **Extended thinking** — per-session adaptive / disabled / budgeted thinking,
  switchable live and re-applied on resume/fork/clear.
- **Usage tab + account** — session cost/token totals and authenticated-account
  info (email/org/subscription) in the Settings Usage tab.
- **Live code-block streaming** — fenced code blocks render as they stream,
  split into text/code segments.
- **Crash recovery** — sessions auto-recover from CLI subprocess crashes; the
  old auto-fork is replaced by an explicit Resume/Fork choice in the composer.
- **Session sleep (dormant)** — manual sleep releases a session's resources;
  the sidebar animates the sleeping transition.

### Added

- **App Plugins / marketplace**
  - Framework: manifest loader + validator, budgeted JSON-RPC runtime,
    declarative contribution points (commands / context menus / actions /
    settings / widgets), status-indicator override, WS `app-plugin-event`
    bridge, `usePluginWidgetStream` client hook.
  - Marketplace: GitHub distribution + auto-scan catalog, `subdir` threading,
    bundled official catalog seeded into `dist`, non-mutating update detection,
    one-click update-all, Bundled/local labels, local refresh re-parse.
  - Plugins: **Translator** (configurable model + target language, caching,
    Retry bypasses cache), **Idle auto-compact** (idle time + threshold +
    min-history config), **System Stats** (interval/disk/metrics config,
    GPU/CPU sensor coverage, live config reload).
  - `@claude-react-web/plugin-api` SDK for plugin authors.
- **Profiles** — `ProviderProfile` type + pure resolver, legacy-config
  migration, per-session `profileId` persisted on metadata, `setProfile` /
  `/sessions/:id/profile` surface, effective-profile model resolution, profile
  validation on create.
- **Model groups** — `modelGroups` schema, pure `resolveGroup` /
  capabilities / fallback, tier-aware env routing + capability declaration,
  `/model-group` route, Model Groups tab, model-picker group switch.
- **Tasks** — background-tasks pipeline, per-card background buttons, composer
  Send/Interrupt → Background morph, `POST /sessions/:id/tasks/background` and
  `/tasks/:taskId/stop`, task count in WorkingBubble.
- **Prompt suggestions** — `promptSuggestions` option, psug channel mirroring
  context-usage, composer placeholder with Tab-to-fill.
- **File rewind** — `POST /sessions/:id/rewind-files` with dry-run diff
  (SDK `rewindFiles`), right-click entry point.
- **Thinking** — per-session extended-thinking config (`adaptive` /
  `disabled` / `enabled` + budget), live switch, re-applied on resume/fork.
- **Usage / account** — Settings Usage tab, `rate_limit_event` cards,
  authenticated-account info (`accountInfo`), fatal rate-limit divider.
- **Notifications** — CLI notification frames surfaced as browser/OS
  notifications with a test-notification action.
- **Session title** — auto-title of untitled sessions from the first user
  message (never overwrites a user-named session), `POST /sessions/:id/title`.
- **Discard + resume** — turn-anchor + result-frame sidecars, discard UI,
  resume permission-mode carry, transiently-terminated session resume.
- **Dormant sleep** — manual session sleep, animate sleep→dormant, no
  auto-resume of deliberately-slept sessions on refresh/group-switch.
- **Auto-compact** — per-session auto-compact window with a draggable ContextBar
  marker, corrupt-turn resilience.
- **Crash recovery** — auto-recover from CLI subprocess crashes, Resume/Fork in
  the composer, racing-resume dedupe, message-loss fix on restart.
- **Reset / clear-config** — `POST /config/reset` orchestrator, clear
  credentials / log file / MCP/snippet/ui-state/mp stores, ResetConfigDialog in
  the About tab, MCP servers import from Claude CLI config in the setup wizard.
- **MCP** — export configured servers as a versioned JSON file, import with
  preview + conflict surfacing + overwrite semantics, elicitation (OAuth)
  support via `onElicitation`.
- **Markdown / streaming** — live fenced code blocks, defensive image
  rendering, newline/tab preservation, dwell phase labels, StreamingFooter
  plain-text preview.
- **Search** — fully searchable code diffs (count + navigate + highlight),
  recap/pinned header hidden while searching.
- **Input history** — re-architected into a store + per-panel overlay,
  mouse-wheel history switching.
- **UI / a11y** — `useEscapeStack` + `Overlay` primitive (full modal/popover
  migration), WCAG-floor touch targets + focus rings, sidebar collapse (Mod+B),
  session header redesign, connected-card sidebar redesign, shared EmptyState,
  soft-hc skin + radius tokens, tooltip show-delay, question-dialog free-form
  clarification, click-to-copy absolute paths on file cards, EnterWorktree /
  ExitWorktree inline markers, double-tap Escape opens the resume menu.
- **Config** — `maxOutputTokens` option, editable session title in Settings.

### Fixed

- **App Plugins** — asset route path extraction, settings-tab overflow, install
  button sizing, DirectoryPicker cut off inside the settings modal, update-all
  refresh-error surfacing, white-screen diagnostic capture.
- **Sessions** — message loss across restart, duplicate `claude.exe` from
  racing resumes, transient CLI spawn failures, corrupt context-bucket handling,
  oversized `tool_result` capped on disk-replay, stream_event deltas no longer
  evicting durable messages from the replay ring.
- **Subagents** — WorkingBubble Waiting state survives server-restart replay,
  late completion of background subagents not dropped, async completion detected
  via transcript watcher, real result restored after refresh, post-replay sweep
  guarded to disk-replay only, dismiss works for sync and async.
- **Groups / panels** — /clear/restart/fork no longer flash sessions under
  "Ungrouped", sibling panels stop reloading on /clear/close/reorder, group
  position preserved across swaps.
- **Chat UX** — jump-to-bottom flash on session switch, follow-new-messages
  re-pin after streaming footer exits, streaming-footer plain-text preview.
- **Git** — lone `REBASE_HEAD` no longer treated as an in-progress rebase,
  stash pop/drop buttons size to text.
- **Persistence** — `writeAtomic` hardened against Windows file-lock races,
  dead `defaultMpStateDir` removed, `requireAuthToken` status code.
- **Security** — network-broker IP check unified with `ssrf.ts`, `::ffff:`
  bypass closed.
- **Misc** — synthetic user messages no longer render as "you", unseen-count
  bugs (session switch / /clear / compact / hiddenByDefault), `api_retry` moved
  to a transient slot out of the append-only transcript, history ring split into
  dual budgets with subagent text forwarding.

### Performance

- Sliding-window token rate (3s window, idle-freeze, unified real + char paths).
- Streaming re-render cost cut via text/code segment memoization.
- TodoChecklist / monitor / inline-transcript shimmer normalized across text
  lengths.
- Overlay scrollbar reused on the streaming bubble.

### Internal

- App Plugin framework shipped with `plugins/` as a standalone marketplace repo
  (git subtree split) and `files: ["dist"]` keeping it out of the npm tarball.
- Non-watch dev scripts (`dev:server:once` / `dev:client:once` / `dev:once`).
- README updated to match the current feature set and architecture.
- CHANGELOG process: version bump + changelog commit before tagging.

## [0.6.0] — 2026-07-06

A sizeable release: 187 commits since `0.5.10`. The headline work centers on
**session groups**, a **/clear transition**, a **High Contrast skin**,
**self-built overlay scrollbars**, and an **IndexedDB transcript cache** that
cuts streaming re-render cost and cold-load latency.

### Highlights

- **Session groups** — panels FLIP-animate on group membership changes; the
  group layout is now preserved on refresh (deep-link hash init waits for the
  group list so grouped members open together instead of clobbering each other
  down to one panel). Mobile group behavior and auto-activate-from-ungrouped
  heuristics hardened.
- **/clear transition** — `/clear` now animates the outgoing conversation out
  behind a blur-fade veil (`PanelSlot` wrapper + `useClearAnimation`), and the
  pre-clear conversation is preserved as a resumable session.
- **High Contrast skin** — a VSCode-style HC skin with square corners, square
  scrollbars, and HC-aware checkbox / accent handling. Selectable alongside the
  existing dark/light themes.
- **Overlay scrollbars** — self-built overlay scrollbars across the app,
  replacing the previous native-scrollbar styling.
- **Plan mode** — `Esc` in the plan dialog aborts the turn; a feedback input
  plus "Stop & take over" deny action lets you reject a plan with a message.
- **Permission minimize** — regular (non-plan) tool permissions can be
  minimized; the `ToolCard` shows a "Review" chip while minimized.
- **Resume picker** — rendered as a column-scoped panel overlay instead of a
  global modal.

### Added

- **Plugins / marketplace**
  - `github` plugin source type in the marketplace.
  - Plugin picker in the New Session dialog; `GET /mp/enabled-plugins` endpoint.
  - `enabledPlugins` persisted on `SessionMeta`/`SessionInfo`, threaded through
    provider spawn/resume/fork, `/clear`, auto-resume, and Side Chat; re-injected
    on respawn and stripped from SDK `Options`.
- **Diff cards** — real file line numbers and interleaved unified diff on `Edit`
  cards, plus 3 lines of context around hunks.
- **Filesystem** — `POST /mkdir` endpoint with `validateFolderName`; create-folder
  row in the directory picker.
- **Permissions** — `allowSensitivePathEdits` global toggle; `interrupt?` threaded
  through the deny path so a deny can optionally abort the whole turn.
- **Tool cards** — dedicated `Skill` tool view, plus `SendMessage` and `TaskOutput`
  tool cards (no more raw-JSON fallback for those).
- **Chat panel context menu** — "Close all panels in group" and "Delete session"
  actions.
- **Empty state** — redesigned default chat empty state with icon + title + subtitle.
- **api_retry / system errors** rendered as result-style retry/error dividers.
- **MCP** — focus trap + a11y on the installer dialog; opt-in to globally-disabled
  MCP servers per new session; dropped per-server tool-call timeout (SDK default).
- **Sessions** — `enabledPlugins` accepted + validated on `POST /sessions`.
- **Chat** — smooth scroll-to-bottom via rAF (no stale-target regression);
  `exec` dropped the fixed bash-exec timeout in favor of the abort signal.

### Fixed

- **Memory leaks** — `ProcessMonitor` stderr listeners, App per-session callback
  `Map`s (now a registry that unregisters on panel unmount), and streaming
  re-render/serialize cost.
- **Chat scroll** — eliminated send-time message jitter and the first-message
  scrollbar flash; follow-new-messages is instant; re-pin to bottom when settled
  content grows after the follow animation; jump-to-bottom uses instant scroll.
- **Session store** — IDB cache hardening (deadlock, resurrect, gap-probe, purge),
  `replayReady` cleared on `/clear`, image blocks nested in `tool_result.content`
  dropped during projection, live-turn token-rate accuracy, cold-load ordering,
  min-seq sentinel, and write-failure logging.
- **Session URL** — group layout preserved on refresh; hash is now flushed when
  init runs without a deep-link (a session opened between the session snapshot
  and the group list landing was previously never written to the URL).
- **Plan** — deny messages now contain the rejection needle so `PlanCard` status
  flips correctly.
- **Resume** — `/resume-into-panel` replaces the session in place (panel + group
  - delete old); Side Chat excludes inherited parent history.
- **Diff** — `Edit` card line-number gutters align between context and add/del
  rows; `edit-locate` rejects paths that escape cwd.
- **UI / a11y** — `inert` instead of `aria-hidden` when closing the settings
  modal; `aria-label`/`aria-hidden` on retry and error dividers; question /
  permission modal kept above the pinned message; mid-response disconnect
  rendered as an interrupted divider; tool-status pop animation that replayed on
  scroll removed; collapse end-of-height jump eliminated.
- **Themes** — accent picker hidden in the sidebar for locked skins (HC/Anthropic);
  image-remove buttons themed; glass wash skipped on light + HC; main-body
  background uses `--bg` to avoid inverted empty state under HC.
- **Recap** — no longer auto-fires on empty history after `/clear`.
- **Groups** — only auto-activate group view from a pure-ungrouped view.
- **History reader** — disk timestamp carried as `receivedAt` so restored
  history shows times.

### Performance

- **IndexedDB transcript cache** (Phases 1–3) — write-behind + cold-load, bounded
  render-projection cache, `loadOlder` reads locally, destroy/clear hardening.
  Cuts streaming re-render/serialize cost and cold-load latency.
- Stabilized hook return identity in three hot paths.
- Self-built overlay scrollbars (also a visual improvement).

### Internal

- CI runs on Node 22 (active LTS); `ci.yml` gates on typecheck, lint, test, build.
- Build still produces a single `dist/cli.mjs` (ESM, Node 20+) serving both the
  Hono API and the built React client.

[0.8.0]: https://github.com/LoopGe/claude-react-web/releases/tag/v0.8.0
[0.7.1]: https://github.com/LoopGe/claude-react-web/releases/tag/0.7.1
[0.7.0]: https://github.com/LoopGe/claude-react-web/releases/tag/0.7.0
[0.6.0]: https://github.com/LoopGe/claude-react-web/releases/tag/0.6.0
