# Agent Note: i18n P4 — the surfaces React cannot reach

Status: implemented

## Problem

P0–P3 localised everything that renders inside the React tree. Two P4 surfaces
are outside it, and both fail the acceptance check "the desktop menu follows
the language":

1. **The native application menu (macOS/Linux).** `desktop/menu.ts` builds a
   `Menu` from `shared/desktop-menu.ts`. P2 already translated the *labels* by
   key (`nativeMenuLocale()`), but the locale was resolved **once, from the OS
   environment**, at `installAppMenu()` time. A user who picks 中文 in the app
   still sees an English menu until they restart — and on macOS the menu bar is
   the only chrome there is. Windows is unaffected (custom titlebar + ☰, built
   from the renderer).
2. **The NSIS installer.** It runs before the app exists and draws its own
   wizard; no dictionary can reach it. `electron-builder.yml` had no
   `installerLanguages` at all, so a zh user got an English-only installer.
   That is precisely the drift DSH's `verify-installer-locales` gate exists to
   catch.

## Decision

**Menu: main owns the locale, renderer reports it.**

- `shared/desktop-bridge.ts` gains `DESKTOP_MENU_LOCALE_CHANNEL`
  (`crw:menu-locale`); the preload exposes `setMenuLocale(locale: string)` and
  `src/transport/index.ts` declares it optional on `DesktopBridge` (a preload
  without it, or a test fake, still type-checks).
- `LocaleProvider` fires it from the same effect that owns `configureI18n` and
  `<html lang>` — one owner for "the locale changed, tell non-React systems",
  so the three sinks cannot drift apart.
- `desktop/main.ts` keeps `menuLocale` (seeded from `nativeMenuLocale()` so the
  menu is usable before the window mounts) and rebuilds on the IPC, skipping
  the rebuild when the resolved locale is unchanged. Rebuilding is cheap and
  idempotent; mutating existing `MenuItem`s is not (labels are baked in).

**Installer: config + a gate, not a translation.**

- `electron-builder.yml`: `nsis.multiLanguageInstaller: true` with
  `installerLanguages: [en_US, zh_CN]`. `multiLanguageInstaller` matters —
  without it electron-builder ignores the list and ships the default language.
- `scripts/verify-installer-locales.mjs` joins the two sources: it reads
  `LOCALE_IDS` from `shared/i18n/locales.ts` and the installer list from the
  builder config, and fails when a shipped locale has no installer language, or
  when an installer language outlives a dropped locale. Wired into
  `npm run verify` as `verify:installer-locales`.
- The app→installer name mapping is an explicit table
  (`{ en: 'en_US', zh: 'zh_CN' }`) rather than a derived transform: NSIS names
  are not ISO tags (`zh` is `zh_CN`, not `zh`).

## Alternatives considered

- **Read `config.json` in the main process at boot.** Rejected: the renderer
  already owns the preference (config cache, localStorage seed, `auto` +
  `app.getLocale()`), and duplicating the resolution in main would create two
  sources that can disagree. The initial OS-locale menu is the honest
  pre-mount state, and it is corrected one IPC later.
- **Translate installer strings through the app dictionary.** Rejected: the
  wizard runs before the app binary exists. NSIS has its own language pack
  system; the gate is what keeps the list honest.

## Consequences

- macOS/Linux: switching the language now rebuilds the native menu immediately
  (verified by typecheck + desktop test suite; the rebuild path itself is
  exercised only on a real Electron host, and Windows cannot exercise it at all
  because it has no application menu).
- Adding a locale is now three edits (dictionary, `LOCALE_IDS`, installer
  mapping) and the gate names the missing one instead of silently shipping
  English-only installers.
- **Still open in P4:** plugin-manifest multilingual fields +
  `resolveText` on the marketplace card, and the `README.zh-CN.md` pairing
  (which the research report recommends *not* doing yet). The plugin work
  touches the manifest validator (nine contribution kinds each validate a
  `title`) and every plugin render site, so it gets its own review pass.
