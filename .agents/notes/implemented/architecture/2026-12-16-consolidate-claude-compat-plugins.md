# Agent Note: Consolidate the Claude compatibility plugins into claude-plugins

Status: implemented

## Problem

Three bundled, default-installed App Plugins each owned one Claude CLI compatibility surface: `claude-plugins` (git-repo marketplace compatibility, contribution sources, `marketplace-tools`, marketplace settings page), `claude-adoption` (`transcriptImporters` for Claude CLI sessions), and `claude-memory` (`memorySources` for the CLAUDE.md chain and `memoryStores` for the read-only project auto-memory store). The plugin roster showed three near-identical "Claude ..." entries with separate enable toggles and permission grants for what is one compatibility story, and there was no way to keep the unified plugin while turning one capability off.

## Decision

- `claude-plugins.claude-react-web` (v1.1.0) is the single bundled, default-installed plugin for all three surfaces. Its manifest declares the existing marketplace contributions plus `transcriptImporters` (`claude-cli`, format `claude-cli`, root `claude.projects`, `adoptOnResume: true`), `memorySources` (`claude-md`), and `memoryStores` (`claude`), and unions the permissions: `agent.contributions`, `process.execute`, `sessions.transcript.read`, `sessions.transcript.import`, `memory.files.read`.
- The manifest adds three boolean `configuration.properties` switches (all default `true`, localized): `claude-plugins.claude-react-web.marketplace`, `claude-plugins.claude-react-web.adoption`, `claude-plugins.claude-react-web.memory`. The host renders the saved form in Plugin Detail from the declarative configuration and stores it in the shared `<stateDir>/app-plugins/data/<id>/config.json`.
- `src/service.ts` reads `ctx.config.get()` on activate and registers only the enabled capabilities' host leases: marketplace contribution sources + `marketplace-tools` + store sync; the `claude-cli` transcript importer; the `claude-md` memory source + `claude` memory store. Turning a switch off disposes its leases (contribution sources trigger `ctx.contributions.refresh()` so live sessions drop marketplace contributions); turning it back on re-registers them. The existing 2 s sync timer also re-reads config, so an edit written by the other host applies within one tick; a local save goes through the host configuration reload (deactivate → activate). Marketplace-off keeps the eight internal commands registered but inert (`list` returns `{ marketplaces: [], disabled: true }`, and the settings page shows a disable notice); marketplaces.json and per-plugin enabled flags stay untouched on disk.
- The converters moved to `plugins/claude-plugins/src/adoption.ts` and `plugins/claude-plugins/src/memory.ts` (the latter reuses `shared/project-slug.ts` and keeps the working-tree `unavailable` candidate support). `plugins/claude-adoption/` and `plugins/claude-memory/` are removed from the repo and the marketplace catalog. `BUNDLED_PLUGIN_IDS` drops both ids; `DEFAULT_INSTALLED_BUNDLED` lists only `claude-plugins`; `RETIRED_BUNDLED_PLUGIN_IDS` adds `claude-adoption.claude-react-web` and `claude-memory.claude-react-web`, so boot drops their installed records and shared desired entries the same way `git-panel` was retired. The legacy marker id list stays as the pre-ids marker fact.
- Qualified contribution ids change to `claude-plugins.claude-react-web.claude-cli`, `claude-plugins.claude-react-web.claude-md`, and `claude-plugins.claude-react-web.claude`. The switches are behavior gates, not per-feature permission grants: manifest permissions remain plugin-wide because the plugin API has no dynamic permission requests.

## Alternatives considered

**Keep the three plugins separate.** Preserves per-capability permission consent and lets a user remove or disable one capability without the others — the earlier `claude-memory` split chose this to keep permission sets small and isolate failure effects ([CLAUDE.md memory plugin](2026-12-07-claude-memory-plugin.md)). Rejected: the capabilities are one Claude compatibility story, the user asked for one plugin, and the in-process plugin trust model treats permissions as consent UX rather than a sandbox; the internal switches recover the behavioral separation without the three roster entries.

**Merge into one plugin with no internal switches.** Simpler service (register everything on activate) and matches the un-switched previous behavior, but makes the three capabilities all-or-nothing. Rejected after review asked for per-capability switches.

**Keep the old plugin ids as aliases or dual-register during migration.** A transition window could keep `claude-adoption` running until `claude-plugins` is re-consented, but two registered importers/sources would collide and two plugins would own the same Claude conventions. Rejected: the existing retired-bundled mechanism drops the old records cleanly and the host keeps one owner per surface.

## Consequences

- Existing `claude-plugins` installs gain three declared permissions, so the next boot's revalidation puts the plugin into `permission-required`; until the user re-consents, all three capabilities (and marketplace contributions) are inactive, and the retired `claude-adoption`/`claude-memory` records are already dropped — there is no fallback window. After consent, the three switches default to on and match the pre-merge behavior.
- Turning a switch off stops host registration and file access at runtime, but the plugin's permission grant still covers all five permissions, and the other host sees the change only through the 2 s config sync (or its own reload). Disabling the memory or marketplace switches never deletes Claude files, `marketplaces.json`, or enabled-plugin flags.
- The transcript importer id is transient (scan → import inside one call; nothing persisted). The memory store id is runtime-only. The memory source id is written into durable instruction events as `source`; a resumed pre-merge session whose visible CLAUDE.md group carries the old `claude-memory.claude-react-web.claude-md` source could see one transient `Instructions removed` only if the new source fails as a whole before any new change event is written, then the next successful read re-sets it. No compatibility shim is added.
- Uninstalling `claude-plugins` removes marketplace compatibility, transcript adoption, and CLAUDE.md/auto-memory reading together; the built-in `AGENTS.md` reader and the writable own auto-memory store are unaffected.

## Related

- [CLAUDE.md memory plugin](2026-12-07-claude-memory-plugin.md)
- [Claude plugin compatibility as an App Plugin](2026-12-10-claude-plugin-compat-as-app-plugin.md)
