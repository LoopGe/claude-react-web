# Agent Note: Terminal clipboard shortcuts and right-click menu

Status: implemented

## Problem

Text in the embedded terminal could not be copied. Mouse drag selection worked
(`term.getSelection()` returned the text), but pressing Ctrl+C sent `0x03` to
the PTY and cleared the selection: xterm.js does not bind copy/paste keys — its
keydown handler turns Ctrl+C into ETX and Ctrl+V into SYN, calls
`preventDefault()`, and forwards the byte to the PTY. Chromium only dispatches
the native `copy`/`paste` events as the keydown default action, so neither ever
fired. Ctrl+Shift+C was swallowed without copying; Ctrl+V typed `^V`. In the
Electron desktop host there is no native context menu either, so no copy path
existed at all. Ctrl+C on a selection could even interrupt a running command
while the user expected a copy. Verified against the pinned `@xterm/xterm`
6.0.0 in Chromium before changing code. This extends the [embedded terminal
decision](2026-11-21-embedded-terminal.md) with the clipboard contracts it left
open.

## Decision

### Clipboard shortcuts

`src/components/terminal/terminal-clipboard.ts` owns the keyboard policy
(`resolveTerminalClipboardIntent`), and `TerminalBody` installs it through
`term.attachCustomKeyEventHandler` after `term.open`:

- Windows/Linux: Ctrl+C copies **only when a selection exists**; without one it
  stays SIGINT. Ctrl+Shift+C copies-or-noops (never SIGINT). Ctrl+V and
  Ctrl+Shift+V paste.
- macOS: Cmd+C copies and Cmd+V pastes; Ctrl+C remains SIGINT and Ctrl+V
  remains `^V`.
- AltGr (`ctrl+alt`) and the other platform's primary modifier never qualify.

Copy writes `term.getSelection()` through `writeClipboard` (the app's single
clipboard writer, which also covers the LAN-HTTP origin where
`navigator.clipboard` is absent); a blocked write toasts `copy.failed` on both
the keyboard and menu paths. Paste returns `false` from the handler so xterm
does not cancel the keydown; the browser's native paste event then reaches
xterm's own paste listener (bracketed paste and newline normalization stay
intact).

### Right-click menu

`TerminalBody` intercepts `contextmenu` on `.terminal-body` in the CAPTURE
phase (`preventDefault` + `stopPropagation`), so xterm's own `rightClickHandler`
(which stuffs the selection into the hidden textarea for the browser's native
menu — absent entirely under Electron) never runs. Firefox binds xterm's
right-click handler to button-2 `mousedown` instead, so the same capture phase
stops button-2 mousedown on the container too (left-button mousedown is
untouched so drag selection still works). `TerminalBody` snapshots
`{ x, y, hasSelection, selection }` and mounts `TerminalContextMenu`, which
reuses the app `ContextMenu` (same component as Composer/Chat) with three rows:

- **Copy** — the same `writeClipboard(selection)` path as Ctrl+C (failure toasts
  `copy.failed`); disabled without a selection.
- **Paste** — `navigator.clipboard.readText()` → `term.paste(text)` (xterm's
  public paste path: newline normalization + bracketed paste, then `onData` →
  `channel.input`; failure toasts `terminal.pasteFailed`); disabled unless the
  shell is running (`channel.state.status === 'running'`), read live so a
  shell exiting while the menu is open disables it.
- **Select all** — `term.selectAll()`.

Focus stays in the terminal textarea (`ContextMenu` `autoFocus=false`); the
floating-surface window-capture Escape handler closes the menu before xterm
sees the key, so Escape never leaks to the PTY. `TerminalBody` owns the
clipboard actions (reads, writes, toasts, refocus); the menu component is
presentational. Each action refocuses the terminal (clicking a menu button
moves focus onto the button, which then unmounts; paste refocuses on every
path, including an empty or blocked clipboard read). Hiding the terminal
(`visible` → false) closes the menu because the portal would otherwise outlive
the `display:none` overlay.

## Alternatives considered

**Rely on the native copy event only.** Works for Ctrl+C and Ctrl+Insert, but
Ctrl+Shift+C is browser-reserved and dispatches no copy event, and the
Electron/LAN-HTTP paths get no app-level guarantee. `writeClipboard` already
owns every clipboard write in the app.

**Keep xterm's native right-click (browser context menu).** Unavailable under
Electron and inconsistent with the app's own menus; the capture-phase
interception replaces it on both surfaces.

**A bespoke terminal menu.** The shared `ContextMenu` already carries portal,
viewport clamping, outside/Escape dismissal and keyboard navigation; Composer
uses the same Copy / Paste / Select all trio.

**Reuse `composer.pasteFailed` for the terminal toast.** The text is the same
today, but the runtime dictionary keeps clipboard-failure copy surface-scoped
(`composer.*` says "use Ctrl+C/Ctrl+V instead" for the composer; terminal has
its own keys so the advice can diverge). Copy failures reuse the global
`copy.failed`, which is already surface-neutral.

## Consequences

- Selection + Ctrl+C now copies and keeps the selection; Ctrl+C with no
  selection still interrupts the shell.
- `terminal-theme.ts` resolves every `--term-*` token to `rgb()`/`rgba()`
  before handing it to xterm. xterm's parser rejects `color-mix()` (the form of
  `--term-selection` and, with surface alpha, `--bg`) and silently falls back
  to its defaults — the default white-30% selection blends to white-on-white on
  the light theme, making the highlight invisible. Verified against
  `@xterm/xterm` 6.0.0 in Chromium; pinned by `terminal-theme.test.ts`.
- Right-click (browser and Electron) opens the app menu; the browser's native
  textarea menu no longer appears over the terminal.
- Unit-pinned in `terminal-clipboard.test.ts` (policy) and
  `TerminalBody.clipboard.test.tsx` (shortcut wiring, keyboard copy failure
  toast, contextmenu and Firefox button-2 mousedown preemption, menu
  enablement/actions/toasts/refocus, hide-closes-menu); the xterm doubles in
  `TerminalBody.anchor.test.tsx` and `TerminalOverlay.test.tsx` gained
  `attachCustomKeyEventHandler`/selection stubs and a `useToast` mock.
- New i18n keys: `terminal.menu.{copy,paste,selectAll}` (chat) and
  `terminal.pasteFailed` (runtime); copy failures reuse the global `copy.failed`.
