// Composer history navigation: ?/?/Ctrl+P/N/wheel recall over the shared
// input-history hook, plus the draft-image stash handed to the recall API.
// The wheel listener uses a native non-passive listener (React's root onWheel
// is passive) and runs only while the editor is on screen.

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { InputHistoryApi } from '../hooks/useInputHistory'
import type { HistoryImageRecallApi } from '../hooks/useHistoryImageRecall'
import type { PastedImage } from '../types'
import { toPersistedImage, type PersistedImage } from '../state/inputHistoryImages'
import type { RichPromptHandle } from './RichPromptInput'

// Mouse-wheel history navigation tuning. A single wheel notch fires several
// wheel events totalling ~100px of deltaY; accumulate across events and gate
// on time so one notch / trackpad swipe steps exactly one history entry.
const WHEEL_STEP_PX = 80 // accumulated px (deltaMode-normalized) to step once
const WHEEL_STEP_MS = 120 // min ms between history steps
const WHEEL_ACCUM_TTL = WHEEL_STEP_MS * 4 // a pause longer than this discards stale accumulated delta

export interface UseComposerHistoryNavigationOptions {
  editorRef: RefObject<(HTMLDivElement & RichPromptHandle) | null>
  input: string
  setInput: (value: string) => void
  history: InputHistoryApi
  pastedImages: readonly PastedImage[]
  onRecallImages?: HistoryImageRecallApi
  pickerOpen: boolean
  disabled: boolean
  terminated?: boolean
  expanded: boolean
  previewMode: boolean
}

export function useComposerHistoryNavigation({
  editorRef,
  input,
  setInput,
  history,
  pastedImages,
  onRecallImages,
  pickerOpen,
  disabled,
  terminated,
  expanded,
  previewMode,
}: UseComposerHistoryNavigationOptions) {
// After a history step the textarea's caret is still where it was,
// which on a multi-line recall puts you in the middle of the prompt.
// Move it to the end so the next keystroke feels like editing the tail,
// matching bash / Claude Code CLI history behaviour.
const recall = useCallback(
  (text: string) => {
    setInput(text)
    requestAnimationFrame(() => {
      const h = editorRef.current as unknown as RichPromptHandle | null
      if (!h) return
      h.placeCaretIn(text.length)
    })
  },
  [setInput, editorRef],
)

// The live draft's pending images, captured (persisted shape — no
// previewUrl/id, so the stash never references blob URLs that a later
// restore() revokes) when history browsing starts and handed back when ↓
// returns to the draft. Overwritten on every browse entry; safe to leave
// stale after a send (the next entry re-stashes).
const draftImagesStashRef = useRef<PersistedImage[]>([])

// One history step (↑/↓/Ctrl+P/N/wheel). Returns false when there is
// nowhere to go (empty history / at the ends) so callers can keep native
// behaviour (e.g. let the wheel scroll the box).
const recallHistory = useCallback(
  (dir: 'prev' | 'next'): boolean => {
    // isBrowsing must be read BEFORE prev/next — prev flips it on the
    // entering step, which is exactly the stash point.
    const wasBrowsing = history.isBrowsing()
    const next = dir === 'prev' ? history.prev(input) : history.next()
    if (next == null) return false
    if (next.isDraft) {
      // Back to the live draft — hand back what we stashed on entering.
      onRecallImages?.restoreDraft(draftImagesStashRef.current)
      draftImagesStashRef.current = []
    } else {
      // Entry recall. Entering browse stashes the current pending images
      // (persisted shape) before the entry's images replace them; a null
      // id = text-only entry → recallEntry clears what the previous step
      // showed.
      if (!wasBrowsing) draftImagesStashRef.current = pastedImages.map(toPersistedImage)
      onRecallImages?.recallEntry(next.id)
    }
    recall(next.text)
    return true
  },
  [history, input, pastedImages, onRecallImages, recall],
)


// ── Mouse-wheel history navigation ─────────────────────────────
//
// The textarea scrolls its own content once the draft overflows
// max-height. We hijack the wheel for history only at the scroll edges
// (or when the box isn't scrollable at all), so a long multi-line draft
// still scrolls normally — the terminal feel. React registers `onWheel`
// passively at the root (preventDefault is a no-op), so the listener is
// attached natively with `{ passive: false }`.
const wheelLockRef = useRef(-Infinity) // Date.now() of the last history step
const wheelAccumRef = useRef(0) // |deltaY| accumulated toward a step
const wheelAtRef = useRef(-Infinity) // Date.now() of the last wheel event

// `recallHistory` (fresh identity per render — it closes over history /
// input / pastedImages / onRecallImages) changes every keystroke, and
// `pickerOpen` / `disabled` flip on interaction; read them through refs so
// the native listener stays attached instead of rebinding per render.
const latestRef = useRef({ recallHistory })
const pickerOpenRef = useRef(pickerOpen)
const disabledRef = useRef(disabled)
// Layout effects (not passive) so the refs are fresh before paint and the
// native wheel listener never reads a previous render's callback.
useLayoutEffect(() => {
  latestRef.current = { recallHistory }
}, [recallHistory])
useLayoutEffect(() => {
  pickerOpenRef.current = pickerOpen
}, [pickerOpen])
useLayoutEffect(() => {
  disabledRef.current = disabled
}, [disabled])

// The editor is swapped for a preview div in preview mode and gone when
// terminated; re-attach the listener whenever its on-screen presence
// changes (the effect bails out on identical derived booleans otherwise).
const editorShown = !terminated && !(expanded && previewMode)
useEffect(() => {
  if (!editorShown) return
  const el = editorRef.current
  if (!el) return
  const onWheel = (e: WheelEvent) => {
    // Wheel is a pointer-position event (unlike the keyboard history keys,
    // which are inherently focus-gated): only navigate when the composer is
    // actually focused, so scrolling over an unfocused/empty box scrolls the
    // page instead of clobbering the draft and stealing focus.
    if (document.activeElement !== el) return
    // Wheel events don't carry isComposing; track IME via composition
    // events (mirrors the Enter/Tab guards). Focus loss ends composition
    // even when some IMEs skip compositionend, so onBlur resets it too.
    if (pickerOpenRef.current || disabledRef.current) return
    // Check IME composition state via the RichPromptHandle.
    if ((el as unknown as RichPromptHandle).isComposing?.()) return

    // deltaMode: 0 = pixels, 1 = lines, 2 = pages → normalize to px.
    let dy = e.deltaY
    if (e.deltaMode === 1) dy *= 16
    else if (e.deltaMode === 2) dy *= el.clientHeight
    if (dy === 0) return

    const now = Date.now()
    // A pause longer than the accumulator TTL means the previous partial
    // notch is no longer in flight — start over so a stale surplus can't
    // trigger a phantom step on the next tiny nudge.
    if (now - wheelAtRef.current > WHEEL_ACCUM_TTL) wheelAccumRef.current = 0
    wheelAtRef.current = now

    // Accumulate; a direction flip resets so alternating jitter can't
    // build up toward a step.
    if (Math.sign(dy) !== Math.sign(wheelAccumRef.current)) wheelAccumRef.current = 0
    wheelAccumRef.current += dy
    if (Math.abs(wheelAccumRef.current) < WHEEL_STEP_PX) return

    // Scroll-edge guard: let a long draft scroll internally first. When it
    // diverts to native scroll the delta is consumed by the draft scroll,
    // so drop the surplus.
    //
    // The editor TWEENS its height on typing (syncEditorHeight), so
    // `clientHeight` mid-tween is the animated value, not where the box will
    // settle. Testing the live box would make one that is merely growing read
    // as still having room to scroll and swallow the wheel-down that should
    // have recalled history. Judge against the TARGET height instead: the
    // inline px is the settled size, clamped by max-height (a long draft
    // writes its full content height there while max-height holds it short).
    const maxHeight = Number.parseFloat(getComputedStyle(el).maxHeight)
    const target = Number.parseFloat(el.style.height)
    const settledHeight = Number.isFinite(target)
      ? (Number.isFinite(maxHeight) ? Math.min(target, maxHeight) : target)
      : el.clientHeight
    const scrollable = el.scrollHeight > settledHeight + 1
    if (scrollable) {
      if (dy < 0 && el.scrollTop > 0) { wheelAccumRef.current = 0; return }
      if (dy > 0 && el.scrollTop + settledHeight < el.scrollHeight - 1) { wheelAccumRef.current = 0; return }
    }

    // Time gate: one step per notch; clamps fast trackpad momentum. On a
    // block, carry the surplus so a fast swipe doesn't lose a step.
    if (now - wheelLockRef.current < WHEEL_STEP_MS) return

    // Navigate exactly like Ctrl+P/N / bare arrows.
    const { recallHistory } = latestRef.current
    if (!recallHistory(dy < 0 ? 'prev' : 'next')) {
      wheelAccumRef.current = 0
      return // at ends / empty history → keep native scroll
    }
    wheelAccumRef.current = 0
    wheelLockRef.current = now
    e.preventDefault()
  }
  el.addEventListener('wheel', onWheel as EventListener, { passive: false })
  return () => el.removeEventListener('wheel', onWheel as EventListener)
}, [editorShown, editorRef])


  return { recall, recallHistory }
}
