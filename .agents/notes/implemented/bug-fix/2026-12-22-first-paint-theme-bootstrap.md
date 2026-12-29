# Agent Note: First-paint theme bootstrap and hidden desktop window reveal

Status: implemented

## Problem

On a first launch (or any load whose stored preference is light / system-light)
the app painted one dark frame before turning light. Three independent
defaults were dark: the stylesheet's `:root` token block, the Electron
`BrowserWindow` background (`#1a1d24`), and the Windows titlebar overlay's
symbol colour (`#e6e8eb`). The stored preference was only applied by
`useTheme`'s passive effect after React mounted, so the first paint could not
know it. The desktop host made it worse by creating the window visible, so the
OS window background showed before the renderer had resolved anything.

## Decision

- `index.html` carries a synchronous inline `<script>` in `<head>` that resolves
  `claude-react-web:theme` (default `system`, resolved via
  `prefers-color-scheme: light`) and writes `data-theme` before stylesheets and
  the app bundle load. In the desktop host it also pushes the resolved glyph
  colour to the Windows caption overlay through `setTitlebarTheme` — win32
  only, since the overlay exists solely where the window is created with
  `titleBarOverlay` (see [Linux titlebar-overlay startup
  crash](./2026-12-29-linux-titlebar-overlay-startup-crash.md) for what an
  unguarded send cost on Linux) — so the pre-mount overlay does not stay on
  the OS-scheme guess. The script's key and
  accepted values mirror `src/utils/theme.ts`, and
  `src/utils/theme-bootstrap.test.ts` executes the real script from
  `index.html` against stored/system/invalid/OS values and the desktop bridge.
- The desktop host imports `nativeTheme`, derives its window `backgroundColor`
  and initial titlebar `symbolColor` from the OS scheme, and creates the main
  window with `show: false`, revealing it on `ready-to-show` (or a main-frame
  `did-fail-load` / rejected `loadURL`, so a broken load remains visible
  instead of leaving an invisible process). `showPrimaryWindow` defers while
  the first reveal is pending. The renderer still re-syncs caption colours
  through the existing `crw:titlebar-theme` bridge on mount and theme changes.

## Alternatives considered

**Making the stylesheet default light or following `prefers-color-scheme` in
CSS.** Cannot honor an explicit stored `light`/`dark` override; CSS has no
access to localStorage. The inline script is the only place early enough to
choose between the two.

**Applying the theme in `main.tsx` before React renders.** Module scripts are
deferred and wait for the CSS graph, so a frame can paint first. Inline head
script runs before both.

**Setting `backgroundColor` to a fixed light/dark value.** Still mismatches the
stored preference whenever it differs from the OS scheme. `show: false` plus
`ready-to-show` removes the visible pre-content frame; the dynamic background
only covers the brief hidden interval and titlebar glyphs.

## Consequences

The inline script duplicates the theme storage key, the three accepted mode
strings, and the light/dark glyph colours. The new test pins the key, executes
the real script against stored/system/invalid/OS values, and asserts the glyph
colours plus `TITLEBAR_HEIGHT_PX`; the colour hexes themselves remain manually
mirrored from `tokens.css`. Theme preference applied after mount
(the user toggling in the panel) is unchanged and still uses the
`.theme-transitioning` crossfade. Skins, transparency, and accent still apply
after mount and remain out of scope for this first-paint bootstrap.
