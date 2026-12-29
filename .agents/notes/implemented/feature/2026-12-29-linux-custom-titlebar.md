# Agent Note: Linux desktop gets the frameless custom titlebar

Status: implemented

## Problem

On Ubuntu the desktop app stacked three chrome rows: the native GTK titlebar
(painting the `(N) claude-react-web` document title plus native window
buttons), the native menu bar (File/Edit/View/Window/Help), and the app's
own header. Windows replaces the first two with the header itself and macOS
keeps a thin native titlebar with the menu on the screen top — Linux had no
adaptation at all: `buildWindow` kept the native frame and
`installAppMenu` kept the full native menu, deliberately, because the
renderer only drew its ☰ and registered the conventional accelerators on
win32.

## Decision

Linux joins win32's frameless chrome, gated in the renderer by one derived
flag:

- `desktop/main.ts` builds the win32/linux window with the same triple —
  `frame: false` + `titleBarStyle: 'hidden'` + `titleBarOverlay`. Probed on
  Electron 45.7.0 / Wayland before committing: the overlay only activates
  with `titleBarStyle: 'hidden'`; `titleBarOverlay` on its own throws
  `Titlebar overlay is not enabled`.
- `desktop/menu.ts` clears the application menu on every non-darwin
  platform; the renderer ☰ (shared `desktop-menu.ts`, `windows` flatten)
  replaces it. The windows flatten is kept on both hosts on purpose: its
  window-action rows are platform-neutral and it is the set that carries a
  real Quit row.
- `src/App.tsx` derives `framelessChrome` (`customTitlebar && platform !==
  'darwin'`) and drives the `titlebar-win` root class (drag strip), the ☰
  render, the caption-theme sync, and the renderer-registered accelerators
  (mod+n / mod+, / mod+r / zoom / f11 …) from it; `alt+n` is skipped
  wherever mod+n is registered so the palette lists one New Session row.
- `src/host-capabilities.ts`: `customTitlebar` is true for every desktop
  platform, `nativeMenu` is darwin-only.
- `index.html`'s first-paint bootstrap and the main-process
  `crw:titlebar-theme` guard both accept win32+linux, mirroring the window
  construction — the invariant that [the startup
  crash](../bug-fix/2026-12-29-linux-titlebar-overlay-startup-crash.md)
  established.

## Alternatives considered

**Keep the native frame and only drop the menu bar.** Three rows become
two with zero WM risk, but the native titlebar still duplicates the app
header's own chrome and the ask was parity with Windows — and the overlay
recipe had already been verified to work, so the cheaper end state was not
actually cheaper to live with.

**Keep the native menu, take only the custom titlebar.** The menu bar would
still sit between the titlebar and the header; worse, installing a menu
fights the frameless chrome — Alt pops a row that steals the drag strip,
which is exactly why win32 clears it.

**Detect the WM and adapt per desktop (CSD on GNOME, native elsewhere).**
One recipe works across GNOME and KDE under Wayland; per-WM branches would
double the surface for a cosmetic difference.

**Restyle from the renderer while keeping the native frame.** Impossible:
the GTK titlebar and menu bar are drawn by the window manager, not the
page.

## Consequences

Ubuntu's desktop header is now one row — the app's own, with the native
caption buttons overlaid top-right and the ☰ replacing the menu bar.
`document.title` keeps the unread count for the taskbar and Alt-Tab even
though the titlebar no longer paints it.

Knowingly given up:

- The native-menu role accelerators on linux move into the renderer
  shortcut block; `Ctrl+Q`, which had a native Quit row (`quit-linux`), is
  now unbound — Quit lives in ☰ → File and on the window close button.
- Force Reload and the mac-style Zoom row are role-only and stay out of the
  ☰, exactly as on win32.
- The Alt-key menu bar is gone on linux, as on win32.
- Frameless WM interactions on linux (edge resize, double-click maximize,
  snapping) are Electron's to provide; they were verified by hand on
  GNOME/Wayland against the first packaged build, not by an automated test.

## Testing

`host-capabilities`, `window-controls` and `theme-bootstrap` pins were
updated with the change: linux reports `customTitlebar` and no
`nativeMenu`; the titlebar-theme IPC applies on win32+linux and refuses
darwin; the first-paint bootstrap sends on win32+linux and not on darwin.
The window-recipe probe is recorded under Decision.
