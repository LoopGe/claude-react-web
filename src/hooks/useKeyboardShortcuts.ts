// Global keyboard shortcut dispatcher.
//
// Hangs a single `keydown` listener on window and routes matching events
// to the handler you registered. Handlers are keyed by a canonical string
// form ("mod+1", "alt+w", "escape", …) so the caller doesn't have to
// hand-match KeyboardEvent fields.
//
// "mod" means Ctrl on Linux/Windows and Meta (Cmd) on Mac — we accept
// either so shortcuts feel native on both. "ctrl" and "meta" are the
// platform-fixed tokens: "ctrl" matches ONLY Ctrl on every platform,
// "meta" ONLY Cmd/Meta — for combos that must not follow the platform
// convention (e.g. the terminal's Ctrl+` — Cmd+` is macOS window cycling).
//
// Input-safe: by default we SKIP the handler if the event target is a
// text input (textarea / input / contenteditable), so typing a prompt
// doesn't accidentally trigger app-level shortcuts. Pass `allowInInput`
// on a specific shortcut to override (useful for Esc).
//
// Listener stability: the keydown listener is registered exactly once
// (on mount). Changing the `shortcuts` array only updates a ref — no
// remove/add cycle, no identity churn, no micro-disruptions to the
// browser's event pipeline.

import { useEffect, useLayoutEffect, useRef } from 'react'

export type ShortcutHandler = (e: KeyboardEvent) => void

export interface Shortcut {
  /** Canonical combo string, e.g. "mod+1", "alt+w", "escape", "shift+?". */
  combo: string
  handler: ShortcutHandler
  /** If true, the handler fires even when an input/textarea is focused.
   *  Needed for universal dismissal keys like Esc. Default false. */
  allowInInput?: boolean
  /** Description shown in any future UI that lists shortcuts. Optional. */
  description?: string
  /** When true, the command palette omits this entry even though it carries a
   *  description — for capability-gated actions hidden on unsupported hosts
   *  (e.g. the terminal toggle where node-pty is unavailable). The shortcut
   *  itself stays registered so a keypress can still surface a notice. */
  paletteHidden?: boolean
  /** When true, the command is one of the idle palette's few "Quick actions"
   *  (new session, resume, shortcuts help, …) instead of appearing only in
   *  the full searchable Commands list. Palettes are navigation-first: the
   *  idle surface stays short so recent conversations remain visible. */
  palettePrimary?: boolean
  /** Optional unguarded action the command palette invokes INSTEAD of
   *  `handler`. The keydown `handler` may carry invocation-context gates (e.g.
   *  modal suppression) that must not apply to an explicit palette activation —
   *  the palette being open is itself a modal, so a modal-gated handler would
   *  no-op on every palette click. The dispatcher always uses `handler`; only
   *  the palette prefers this override. */
  paletteAction?: () => void
}

export function useKeyboardShortcuts(shortcuts: Shortcut[]): void {
  // Keep the latest shortcuts in a ref so the single keydown listener
  // always sees up-to-date handlers without being torn down and
  // re-attached. The listener is registered once (empty dep array);
  // the ref is updated via useLayoutEffect to avoid writing during
  // render (react-hooks/refs).
  //
  // Combos are pre-normalized so the keydown handler avoids repeated
  // string parsing on every keystroke.
  const shortcutsRef = useRef<Array<Shortcut & { _normalisedCombo: string }>>([])
  useLayoutEffect(() => {
    shortcutsRef.current = shortcuts.map((s) => ({
      ...s,
      _normalisedCombo: normalise(s.combo),
    }))
  })

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // IME composition (CJK input): keydowns during composition carry
      // isComposing=true. No shortcut may fire in that window — above all
      // Escape, which the IME uses to cancel the candidate/composition
      // window: without this guard that press would fall through to the
      // escape chain and interrupt the turn / pop the resume picker
      // mid-composition (and the dispatcher's preventDefault can block the
      // IME cancel itself). Composer's own Enter/Tab handlers apply the
      // same guard (Composer.tsx isComposing checks).
      if (e.isComposing) return
      const combo = eventCombo(e)
      if (!combo) return
      // A registered `mod` accepts either physical modifier, so the event's
      // concrete combo (ctrl/meta tokens) is compared against its mod-collapsed
      // variants too: ctrl→mod, meta→mod, and ctrl+meta→mod (both held).
      // `ctrl`/`meta` registrations only ever equal the concrete form.
      const candidates = [combo]
      if (e.ctrlKey) candidates.push(combo.replace('ctrl+', 'mod+'))
      if (e.metaKey) candidates.push(combo.replace('meta+', 'mod+'))
      if (e.ctrlKey && e.metaKey) candidates.push(combo.replace('ctrl+meta+', 'mod+'))
      for (const s of shortcutsRef.current) {
        if (!candidates.includes(s._normalisedCombo)) continue
        if (!s.allowInInput && isInputTarget(e.target)) return
        // preventDefault: shortcuts like Alt+W / Ctrl+1 shouldn't trigger
        // browser default behaviour (open menu, switch tab). The handler
        // itself is free to re-enable propagation if it wants.
        e.preventDefault()
        s.handler(e)
        return
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}

/** Reduce a KeyboardEvent to its combo string with the CONCRETE modifier
 *  tokens (ctrl/meta stay distinct; the mod collapse happens at match time).
 *  Modifier order is fixed: ctrl, meta, alt, shift. */
function eventCombo(e: KeyboardEvent): string | null {
  const key = e.key.toLowerCase()
  // Ignore modifier-only presses.
  if (key === 'control' || key === 'meta' || key === 'alt' || key === 'shift') return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('ctrl')
  if (e.metaKey) parts.push('meta')
  if (e.altKey) parts.push('alt')
  if (e.shiftKey) parts.push('shift')
  parts.push(key)
  return parts.join('+')
}

/** Canonicalise user-written combos: lowercase, fixed modifier order
 *  (ctrl, meta, mod, alt, shift). `ctrl`, `meta` and `mod` stay distinct
 *  tokens; `cmd` aliases `meta`, `option` aliases `alt`. */
function normalise(combo: string): string {
  const parts = combo.toLowerCase().split('+').map((p) => p.trim())
  const mods = new Set(parts.slice(0, -1))
  const out: string[] = []
  if (mods.has('ctrl')) out.push('ctrl')
  if (mods.has('cmd') || mods.has('meta')) out.push('meta')
  if (mods.has('mod')) out.push('mod')
  if (mods.has('alt') || mods.has('option')) out.push('alt')
  if (mods.has('shift')) out.push('shift')
  out.push(parts[parts.length - 1])
  return out.join('+')
}

function isInputTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false
  const tag = t.tagName
  if (tag === 'TEXTAREA' || tag === 'INPUT') return true
  if (t.isContentEditable) return true
  return false
}
