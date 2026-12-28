# Agent Note: Passive desktop update button with a download-complete install dialog

Status: implemented

## Problem

The desktop update channel surfaced a discovered release with a native
three-button modal (Download / Remind me later / Skip this version) that
could pop while the main window sat hidden in the tray — a dialog the user
never asked for, answering a question they did not have yet (the download
is cheap to start later; nothing is lost by not deciding now). The dialog
was also English-only and showed no download progress, and "Skip" existed
only because the modal itself was a nag that needed a permanent escape
hatch.

## Decision

Discovery, download, and installation split into three surfaces with
increasing interruption cost, and only the last one interrupts:

- **Discovery is passive.** `desktop/updater.ts` publishes a
  `DesktopUpdateState` (`idle | available | downloading(percent) | ready`)
  through `shared/desktop-bridge.ts`; `desktop/main.ts` holds the latest
  snapshot, serves it on `crw:update-state-get`, and pushes changes on
  `crw:update-state-changed`. The renderer shows a resident chip
  (`src/components/DesktopUpdateButton.tsx`) in the brand row — the title
  row never collapses, so the entry survives a collapsed sidebar. The web
  host renders nothing (no bridge) and keeps its own npm nag chain.
- **The click is the download consent.** `autoDownload` stays off; the
  button click (`crw:update-action`) calls `downloadUpdate()`, and the chip
  shows the percent in a tabular-nums label while the transfer runs.
  A failed download returns the chip to `available` — the next click
  retries; there is no "failed" state to acknowledge.
- **Only the completed download interrupts.** `update-downloaded` flips
  the state to `ready` and opens the install confirmation in its own
  frameless window (`desktop/update-dialog.ts` + the second vite entry
  `update-dialog.html`): "已准备就绪 / 安装并重启". Dismissal (✕, Esc,
  window close) is "later" — `autoInstallOnAppQuit` still installs on the
  next quit. Clicking the ready chip reopens the dialog. `restart` calls
  `quitAndInstall(true, true)` (silent install + relaunch — the copy
  promises the app reopens) behind the existing quit-confirmation bypass.

The dialog page is same-origin (`crw://app`), so it reads the renderer's
localStorage theme/skin/accent/transparency and mounts its card as the
shared `.modal` glass surface — no second visual implementation. Its
preload (`desktop/preload-update-dialog.ts`) is a separate, narrow bundle
(status / respond / onChanged only); the main-process dialog validates the
sender window and a revision fence, so a stale or foreign response can
never authorize an install. The dialog owns its window: an answer destroys
it, and a replaced prompt (the ready chip clicked while the dialog is open)
reuses it — callers never close the window themselves, so one prompt can
never destroy another's dialog. All copy is main-owned and localized through
the shared dictionaries (`desktop.update.*` in `common`; the chip's labels
in `nav`). A DEV-only plain-browser harness (the dialog page opened under
`vite` with no preload bridge) renders the same view through a zh
LocaleContext so the look can be reviewed without a packaged build.

**Skip this version is gone from the desktop channel** (store, button, and
tests deleted): it was the escape hatch for a nagging modal. A resident
chip that never pops needs no persistent dismissal; "later" is the whole
model. The web channel's three-state nag is untouched. The offer state
machine (`desktop/update-offer.ts`) dissolved into the updater: with no
discovery dialog there is no per-run dedup, no dialog-pending busy gate —
only "don't let a check supersede a live transfer".

## Alternatives considered

**In-app modal for the install confirmation.** Rejected: the confirmation
must appear while the main window is hidden in the tray, and revealing the
whole window to ask about an install is more intrusive than a standalone
box. The dialog is its own top-level window (same rule as the quit
confirmation).

**Renderer-owned update UI for everything, install included.** Rejected on
the same hidden-window grounds; also, install authorization stays
main-owned behind the narrow preload — the main renderer never gets an
install IPC.

**Keeping the native message boxes.** Rejected: no progress, no theme,
English-only strings, and they cannot match the app's material language.

**A skip affordance on the chip (context menu / dropdown).** Rejected as
scope without a driver: the chip is passive, so there is nothing to
escape. If a real "never show this version again" demand appears, the
store pattern from the superseded note is one file to resurrect.

## Consequences

Bought: a discovered update costs one glance at a corner chip instead of
a modal; the transfer is always user-initiated and visible; the only
interruption in the whole channel is the download-complete confirmation,
and even that is dismissible to install-on-quit.

Given up, knowingly:

- A user who never looks at the brand row never learns an update exists
  (no dialog, no toast) — the deliberate price of passivity.
- No skip: the chip persists until the update is installed or a newer
  release replaces it.
- The install dialog's copy claims the app reopens after install
  (`quitAndInstall(true, true)`); on platforms where relaunch fails the
  user reopens manually.

## Related

- Partially supersedes: [2026-11-24-update-check-subsystem.md](2026-11-24-update-check-subsystem.md) (desktop
  three-button dialog, per-run dedup, persisted skip — all replaced on the
  desktop host; the web three-state nag stands).
- The quit path: [2026-12-14-desktop-close-to-background.md](2026-12-14-desktop-close-to-background.md) (one-shot
  quit-confirmation bypass, `autoInstallOnAppQuit` via `app.quit()`).
- What the user sees after `quitAndInstall(true, true)` on Windows:
  [2026-12-28-desktop-update-install-banner.md](2026-12-28-desktop-update-install-banner.md)
  (native NSIS silent-update banner).
- Prior art studied: DeepSeek Harness `apps/desktop/src/update-*` (custom
  dialog window, revision fences, discard-on-channel-switch — fences
  adopted, channels/mandatory/discard still out of scope).
