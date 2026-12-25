// The xterm owner — the lazy chunk of the terminal overlay. TerminalOverlay
// mounts this ONCE per panel (after first open) inside a keep-alive container
// that is display:none while the overlay is closed, so this component and its
// Terminal instance NEVER remount on open/close. It unmounts only when the
// panel itself is evicted from App's keep-alive cache; the host PTY survives
// and the next mount re-anchors from the channel snapshot.
//
// IO contract (Task 9 channel):
//   - snapshot.screen is the authoritative anchor: applied (reset + write)
//     SYNCHRONOUSLY through the leaf subscribeAnchor listener — on registration
//     (the mount seed) and inside every snapshot dispatch. A passive effect
//     keyed on the snapshot prop would race: an output frame dispatched between
//     the snapshot and the effect's commit is written and then wiped by the
//     rewrite, while the channel's seq has already advanced past it. The
//     listener runs in dispatch order, so the anchor always lands before any
//     later output frame.
//   - live output → term.write through the leaf subscribeOutput listener (no
//     React state, no host re-render per chunk).
//   - onData → channel.input (xterm resolves IME composition internally and
//     emits onData exactly once — no composition handling here).
//   - onResize → channel.resize, driven by FitAddon (the channel guards it on
//     a live generation, so an idle fit sends nothing).
//
// Fit stand-down: a hidden container has clientWidth 0 (same rule as
// useTranscriptScroll); fit is skipped then and re-run on reveal via the
// ResizeObserver. Theme is read from computed CSS variables (both themes) and
// re-read when the root's theme/skin/accent attributes change.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalChannel } from '../../hooks/useTerminalChannel'
import { writeClipboard } from '../../hooks/useCopy'
import { useToast } from '../../hooks/useToast'
import { useT } from '../../i18n/useT'
import { isMacClient } from '../../utils/client-platform'
import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_SCROLLBACK } from '../../../shared/terminal.js'
import { resolveTerminalClipboardIntent } from './terminal-clipboard'
import { createThemeColorProbe, disposeThemeColorProbe, resolveThemeColor } from './terminal-theme'
import { TerminalContextMenu, type TerminalMenuState } from './TerminalContextMenu'

/** Map the app's --term-* tokens (terminal.css, defined in both themes) onto
 *  xterm's ITheme. bg/fg/cursor/selection alias the live app tokens, so the
 *  resolved value already reflects the active theme + accent. Colours are
 *  resolved to rgb()/rgba() first: xterm's parser rejects color-mix() and
 *  silently falls back to its defaults (an invisible selection on light). */
function readTerminalTheme(): ITheme {
  const cs = getComputedStyle(document.documentElement)
  const probe = createThemeColorProbe()
  try {
    const v = (name: string) => resolveThemeColor(probe, cs, name)
    return {
      background: v('--term-bg'),
      foreground: v('--term-fg'),
      cursor: v('--term-cursor'),
      cursorAccent: v('--term-cursor-accent'),
      selectionBackground: v('--term-selection'),
      black: v('--term-black'),
      red: v('--term-red'),
      green: v('--term-green'),
      yellow: v('--term-yellow'),
      blue: v('--term-blue'),
      magenta: v('--term-magenta'),
      cyan: v('--term-cyan'),
      white: v('--term-white'),
      brightBlack: v('--term-bright-black'),
      brightRed: v('--term-bright-red'),
      brightGreen: v('--term-bright-green'),
      brightYellow: v('--term-bright-yellow'),
      brightBlue: v('--term-bright-blue'),
      brightMagenta: v('--term-bright-magenta'),
      brightCyan: v('--term-bright-cyan'),
      brightWhite: v('--term-bright-white'),
    }
  } finally {
    disposeThemeColorProbe(probe)
  }
}

export interface TerminalBodyProps {
  channel: TerminalChannel
  /** Whether the overlay is currently revealed. Drives focus + refit on open;
   *  the body stays mounted (and subscribed) while false. */
  visible: boolean
}

export function TerminalBody({ channel, visible }: TerminalBodyProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const fitNowRef = useRef<() => void>(() => {})
  // Latest channel for the IO callbacks registered once on mount. The channel
  // object identity changes on state/snapshot transitions, but its methods are
  // referentially stable; the ref keeps the callbacks reading the current one.
  const channelRef = useRef(channel)
  useLayoutEffect(() => {
    channelRef.current = channel
  })
  const toast = useToast()
  const tRuntime = useT('runtime')
  const requireTerm = useCallback((): Terminal => {
    const term = termRef.current
    if (!term) throw new Error('terminal clipboard action without a mounted xterm')
    return term
  }, [])
  // Right-click menu position + selection snapshot (null = closed). Rare
  // state: live output never touches it, so the output isolation holds.
  const [menu, setMenu] = useState<TerminalMenuState | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  // Keyboard Ctrl+C and the menu share one copy path so both toast a blocked
  // write the same way.
  const copySelection = useCallback(
    (text: string) => {
      requireTerm().focus()
      void writeClipboard(text).then((ok) => {
        if (!ok) toast.error(tRuntime('copy.failed'))
      })
    },
    [requireTerm, toast, tRuntime],
  )
  // The mount-once key handler closes over this ref; tRuntime changes with the
  // locale, so read the latest callback instead of the mount-time closure.
  const copySelectionRef = useRef(copySelection)
  useLayoutEffect(() => {
    copySelectionRef.current = copySelection
  })
  // Runs after the paste action's async clipboard read, which can resolve
  // after the body unmounted — a missing xterm here is a no-op, not an error.
  const refocus = useCallback(() => {
    termRef.current?.focus()
  }, [])
  // Menu paste: read the clipboard, then hand the text to xterm's own paste
  // path (newline normalization + bracketed paste mode; the textarea is
  // cleared, no direct channel.input needed). The catch covers ONLY readText —
  // a throw from paste itself is a programmer error and must surface.
  const pasteFromClipboard = useCallback(async () => {
    let raw: string | null = null
    try {
      raw = await navigator.clipboard.readText()
    } catch {
      toast.error(tRuntime('terminal.pasteFailed'))
    }
    if (raw) requireTerm().paste(raw)
    refocus()
  }, [requireTerm, refocus, toast, tRuntime])
  const selectAll = useCallback(() => {
    const term = requireTerm()
    term.selectAll()
    term.focus()
  }, [requireTerm])

  // Mount once: create xterm, wire IO + observers. Empty deps — this must NOT
  // re-run on open/close or channel transitions (that would remount xterm).
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim()
    const term = new Terminal({
      theme: readTerminalTheme(),
      fontFamily,
      fontSize: 13,
      cursorBlink: true,
      scrollback: TERMINAL_SCROLLBACK,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    // Clipboard shortcuts: xterm turns Ctrl/Cmd+C/V into PTY control bytes and
    // preventDefaults them, so neither copy nor paste ever reaches the browser.
    // Returning false here hands the key to the clipboard path instead: copy
    // writes the selection through the app's single clipboard writer, paste
    // lets the native paste event reach xterm's own paste listener.
    const isMac = isMacClient()
    term.attachCustomKeyEventHandler((event) => {
      const hasSelection = term.hasSelection()
      const intent = resolveTerminalClipboardIntent(event, hasSelection, isMac)
      if (!intent) return true
      if (intent === 'copy' && hasSelection) copySelectionRef.current(term.getSelection())
      return false
    })
    termRef.current = term
    fitRef.current = fit

    // Fit stands down while hidden (clientWidth 0) and re-runs on reveal.
    // Defined BEFORE subscribeAnchor so the anchor listener's refit works even
    // on the synchronous registration seed (mount into an already-running
    // generation), not just on later dispatches.
    const fitNow = () => {
      if (container.clientWidth === 0) return
      const proposed = fit.proposeDimensions()
      if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return
      // A content-sized container (a lost flex constraint) makes FitAddon
      // measure its own output and add a row per observer tick. Clamp to the
      // server's resize envelope so a runaway body can neither send a doomed
      // frame nor grow the local screen past what the PTY can accept.
      const cols = Math.min(proposed.cols, TERMINAL_MAX_COLS)
      const rows = Math.min(proposed.rows, TERMINAL_MAX_ROWS)
      if (cols === proposed.cols && rows === proposed.rows) {
        fit.fit()
      } else {
        term.resize(cols, rows)
      }
    }
    fitNowRef.current = fitNow

    // Screen anchor first (its registration seed writes the current screen),
    // then live output — both synchronous, so dispatch order is write order.
    const offAnchor = channelRef.current.subscribeAnchor((snap) => {
      term.reset()
      if (snap.screen) term.write(snap.screen)
      // A live generation must match the viewport. On auto-spawn the reveal-fit
      // fires while the anchor is still idle, so its resize is swallowed; refit
      // now that the anchor is live (the hook sets anchorRef/statusRef before
      // dispatching here, so onResize → channel.resize goes through). Without
      // this the PTY stays at the create default (80×24) while xterm renders the
      // viewport size, mis-sizing full-screen programs until a window resize.
      if (snap.state.status === 'running' && snap.terminalId) fitNow()
    })
    const offOutput = channelRef.current.subscribeOutput((data) => term.write(data))
    const dataDisposable = term.onData((data) => channelRef.current.input(data))
    const resizeDisposable = term.onResize(({ cols, rows }) => channelRef.current.resize(cols, rows))

    // Right-click: CAPTURE phase on the container stops xterm's own
    // contextmenu handler (which would stuff the selection into the hidden
    // textarea and pop the browser's native menu — none at all under
    // Electron) before it runs; the app's ContextMenu replaces it.
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      setMenu({
        x: event.clientX,
        y: event.clientY,
        hasSelection: term.hasSelection(),
        selection: term.getSelection(),
      })
    }
    container.addEventListener('contextmenu', onContextMenu, true)
    // Firefox binds xterm's right-click handler to button-2 mousedown instead
    // of contextmenu; stop that mousedown before it reaches the xterm element.
    // Left-button mousedown is untouched so drag selection still works.
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 2) event.stopPropagation()
    }
    container.addEventListener('mousedown', onMouseDown, true)

    const resizeObserver = new ResizeObserver(fitNow)
    resizeObserver.observe(container)

    // Re-read the theme when the root's theme/skin/accent changes (the body
    // outlives theme switches because it is keep-alive).
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readTerminalTheme()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-skin', 'style', 'class'],
    })

    return () => {
      offAnchor()
      offOutput()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      container.removeEventListener('contextmenu', onContextMenu, true)
      container.removeEventListener('mousedown', onMouseDown, true)
      resizeObserver.disconnect()
      themeObserver.disconnect()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      fitNowRef.current = () => {}
    }
  }, [])

  // Hiding closes any open menu — it portals to <body>, so it would otherwise
  // outlive the display:none overlay. Render-phase adjustment for a prop
  // change (the effect-based alternative cascades an extra render).
  if (!visible && menu) setMenu(null)

  // Reveal: focus the terminal and refit (a hidden container stood down).
  useEffect(() => {
    if (!visible) return
    termRef.current?.focus()
    fitNowRef.current()
  }, [visible])

  return (
    <>
      <div className="terminal-body" ref={containerRef} />
      {menu && (
        <TerminalContextMenu
          {...menu}
          // Live lifecycle fact, not the open-time snapshot: the shell can
          // exit while the menu sits open.
          canPaste={channel.state?.status === 'running'}
          onClose={closeMenu}
          onCopy={copySelection}
          onPaste={() => void pasteFromClipboard()}
          onSelectAll={selectAll}
        />
      )}
    </>
  )
}
