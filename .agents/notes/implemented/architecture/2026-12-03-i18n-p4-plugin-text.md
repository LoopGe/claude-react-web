# Agent Note: i18n P4 — plugin manifests speak the window's language

Status: implemented

## Problem

P0–P3 localised the host's own copy. Plugin *content* stayed English-only, and
it is everywhere: the market card, the command palette, the message selection
menu, header chips, the stat widget's accessible name, the plugin detail page,
the config editor, the install preview, the remove confirmation, the resume
dialog's importer badge. A zh user reading a translated app still saw
`Translate`, `Target language`, `Cache translations`.

The fields were typed `string`, so a manifest could not even *declare* a
translation: `"name": { "en": "Translate", "zh": "翻译" }` failed validation and
would have crashed render sites as a `ReactNode`. The narrow fix — accept maps
on `name` and `description` only — was explicitly rejected: the same problem
exists on every contribution title (9 kinds), plus configuration labels.

Two structural questions had to be answered before any code:

1. **Who resolves a map?** The host does not know which language a window is in,
   and a desktop window can switch it while the host runs.
2. **What happens to text that is not rendered by React?** Prompt context, logs
   and diagnostics need one string, not a map.

## Decision

**`LocalizedText = string | { [tag]: string }` is the field type; plain strings
are still accepted everywhere.** `shared/app-plugins/localized-text.ts` owns the
type plus `isLocalizedText`, `localizedTextStrings`, `resolveLocalizedText`,
`resolveHostText`. Resolution chain: exact tag → same language prefix (`zh`
answers `zh-CN` and vice versa) → `en` → first non-empty entry. Every existing
manifest keeps working, and the 130-file copy baseline does not move for them.

**Client-facing text travels unresolved; the client resolves it.** Widened:
`PluginManifest.name/.description`, all contribution `title`/`description`s,
`AppPluginClientInfo.name/.description`, `ToolServerInfo`/registry titles, the
transcript-importer adapter/registry/wire types. Each render site calls
`useLocalizedText()` (`src/i18n/localizedText.ts`), which binds
`resolveLocalizedText` to the live React locale — so a language switch
re-renders immediately, without a reload or a host round-trip. Sorting follows
the resolved label too (`PluginCenterInstalledPane`), and the resume dialog's
search filters on the resolved importer label rather than the raw map.

**Marketplace catalog entries travel the same way.** A marketplace catalog's
own `name`/`description`/`version` are only fallbacks: `name` stays the stable
install/match key and is never localized, while the parser enriches
`AppPluginMarketplacePlugin.displayName` (the manifest's `name`), `description`,
`version` and `contributes.connector` from each plugin's own `crw-plugin.json`,
so the Discover card shows the same localized text as the installed card before
install (catalog text is resolved client-side like every other manifest field).
The bundled `plugins/app-plugins-marketplace.json` therefore carries no
descriptions; a cached remote catalog picks the enrichment up on its next pull.

**Host-internal text resolves to `en`, explicitly.** `resolveHostText()` is used
where a map cannot survive: the plugin-mention group heading and its
`plugin <name>` detail (model context), and the first-party tool-server
description. This is documented as *canonical*, not as "the user's language" —
the host has no window locale, and inventing one per surface is how mixed
languages happen.

**Validation accepts both shapes with identical messages.** The validator's
`checkLabel(value, message, max?)` replaces every `typeof x.title !== 'string'`
check, `isLocalizedText` rejects blank-only maps, and budgets are applied
**per language** via `localizedTextStrings` — text cannot hide in a language the
host happens to skip today. Mention-source titles clamp per variant
(`clampLabel`) instead of slicing whichever string the shape happened to be.
`configuration.properties[].title/.description` were previously unvalidated;
now a *present* value must be well formed, absent stays legal. Contribution
diagnostics stay warnings: a bad label drops the item, the manifest still loads.

`plugins/translator/crw-plugin.json` is the worked example — `en` + `zh` on its
name, description, command, menu and all three config properties.

## Alternatives considered

- **Accept maps only on `name`/`description`.** Rejected by the user as
  insufficient: the cards and palette show command titles and config labels,
  so a half-localised plugin reads worse than an untranslated one.
- **Resolve on the host at load time.** Wrong for a desktop app: the window
  language is a client fact, and a live switch would need a reload. It would
  also permanently lose the other languages.
- **Resolve host-side from the persisted `language` prem.** Tempting, but it
  turns every host surface into a stale cache of a client preference, and it
  does not fix the return path (the client still has to render *something*
  before the pref round-trips). Keeping one rule — client resolves, host keeps
  the map — is cheaper to reason about than two.
- **Server-side fallback chain of `ja`-only manifests.** Kept: a manifest with
  no `en` still renders something, matching the dictionary's "never show a key"
  rule.

## Consequences

- Adding a language to a plugin is now a manifest edit; no host change, no
  rebuild of the dictionary.
- Any new user-visible manifest field must be typed `LocalizedText` and read
  through `useLocalizedText()` — otherwise the type error points at the render
  site, which is the intended guardrail (this task surfaced 15 such sites).
  `AppPluginMarketplacePlugin.displayName`/`description` extend the same rule
  to the marketplace catalog, which is fed from manifests rather than authored
  separately.
- Host-resolved text is canonical English until that context is rebuilt; the
  mention heading and tool-server descriptions do not follow a live switch
  mid-turn. Accepted, and written down rather than silently assumed.
- Two new test files pin the shape: `localized-text.test.ts` (accept/reject +
  the full resolution chain) and `manifest-validator.localized.test.ts` (a
  fully localized manifest validates and keeps the map verbatim; blank maps,
  non-string values and malformed config labels are rejected as warnings). The
  existing validator suites were not modified. `marketplace-parser.test.ts`
  pins the catalog-side enrichment (manifest wins; catalog hints survive an
  absent, silent or malformed manifest) and the shipped `computer-use` entry's
  localized copy.
- Still open in P4: `README.zh-CN.md` pairing — the research report recommends
  accepting drift, and this task did not overturn that.
