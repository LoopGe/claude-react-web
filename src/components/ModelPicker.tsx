// Searchable model dropdown anchored above the composer model chip (the
// model seat's open state). One flat, grouped model list with the lit row
// showing the reasoning level it would run with; a flyout beside the card
// lists "Default" (always) plus that model's levels and declared context
// window. Picking a level commits model + effort together; picking a row
// commits the model with its staged level, else the model's default.
//
// The card is portalled to <body> and positioned in VIEWPORT coordinates
// from `anchor` (the same contract as AgentPicker), with the flyout inside
// the card so it stays within one floating-surface registration and the
// outside-press branch. The shared escape stack and outside-press hook
// dismiss it; focus starts in the search input.
//
// Keyboard: ↑/↓ move the highlight (the flyout follows), ←/→ and Ctrl/⌘+T
// step the lit model's effort through Default + its levels (staged until
// Enter/click; with an active search query the arrows edit the query until
// ↑/↓ has navigated), Enter confirms, Esc closes.

import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { motion, useIsPresent } from 'motion/react'
import type { ModelOptions } from '../hooks/useModelOptions'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useMergedRef } from '../utils/mergedRef'
import { useListSelection } from '../hooks/useListSelection'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { PANEL_SELECTOR, markPortaledSurface } from '../theme'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { usePopoverMotion } from '../utils/transitions'
import { IconCheck, IconChevronRight } from './icons/ToolIcons'
import { SearchField } from './SearchField'
import { useT } from '../i18n/useT'
import { formatContextSize } from '../utils/context-size'
import { cycleEffortLevel, isEffortCycleShortcut } from '../utils/effort-cycle'
import type { EffortOption, ReasoningEffortId } from '../../shared/model-capability'

/** The picker only needs display names + the default, so it accepts the
 *  shared resolver's `ModelReasoning` narrowed to `EffortOption` (the wire
 *  value is irrelevant here). */
export interface ModelPickerReasoning {
  efforts: readonly EffortOption[]
  defaultEffort?: ReasoningEffortId
}

/** Per-model reasoning metadata for the picker: resolve any row's levels from
 *  the profile declarations (the same shared resolver the New Session dialog
 *  uses), and report the session's current explicit level. */
export interface ModelPickerEffort {
  /** The session's current explicit level (undefined = none; the model's
   *  default applies). */
  current?: ReasoningEffortId
  /** Resolve one model id's offered levels and default (the shared
   *  capability resolver's reasoning metadata). */
  resolve: (model: string) => ModelPickerReasoning
}

interface Props {
  /** Client-coordinate anchor (the chip's top-left for 'above'). `source` is
   *  the clicked chip; the portal needs it to stamp the owning panel. */
  anchor: { x: number; y: number; source: Element | null }
  /** 'below' (default) draws down from anchor.y; 'above' subtracts the
   *  measured height from anchor.y ('over a composer chip'). */
  placement?: 'above' | 'below'
  /** Currently selected model id. Undefined/empty means the session has
   *  no explicit model — the first model in the list is treated as the
   *  effective default and marked selected. */
  current: string | undefined
  options: ModelOptions
  /** Model-declared reasoning metadata. Without it (or for a model that
   *  declares no levels) rows show no effort and no flyout opens. */
  effort?: ModelPickerEffort
  disabled?: boolean
  /** Called with the chosen model and, when one was picked, its explicit
   *  level (undefined = no explicit level: the model's default applies). */
  onSelect: (model: string, effort: ReasoningEffortId | undefined) => void
  onClose: () => void
  /** Per-model context-window overrides (the profile's declarations), shown
   *  in the lit row's flyout when the model declares one. */
  contextWindows?: Record<string, number>
}

/** A flattened, selectable row. */
interface Row {
  key: string
  /** The model id this row commits (the raw query for the custom row). */
  modelId: string
  label: string
  /** Secondary muted text (e.g. the raw id under a display name). */
  sub?: string
  /** Group heading shown above this row (only on the first row of a group). */
  heading?: string
  /** True when this row corresponds to the current selection. */
  active: boolean
}

/** Selection sentinel standing for "no explicit level — the model default".
 *  `null` cannot collide with a declared level id (ids are strings). */
type EffortSelection = ReasoningEffortId | null

const NO_REASONING: ModelPickerReasoning = { efforts: [] }

export function ModelPicker({ anchor, placement = 'below', current, options, effort, disabled, onSelect, onClose, contextWindows }: Props) {
  const t = useT('nav')
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  const flyoutRef = useRef<HTMLDivElement>(null)
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listRefMerged = useMergedRef(listRef, setListOs)
  const listId = useId()
  const [query, setQuery] = useState('')
  /** Per-model effort staged with ←/→ (the key is the model id). */
  const [staged, setStaged] = useState<Record<string, EffortSelection>>({})
  /** True once ↑/↓ has moved the highlight since the query last changed — with
   *  a query typed, ←/→ edit the query until the user navigates the results. */
  const [navigated, setNavigated] = useState(false)
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: anchor.x, y: anchor.y })
  const [flyoutPos, setFlyoutPos] = useState<{ top: number; side: 'left' | 'right' | 'over' }>({ top: 0, side: 'right' })
  const { popover } = usePopoverMotion()

  const defaultId = options.defaultModel ?? options.models[0]?.id

  const reasoningOf = useCallback(
    (modelId: string | undefined) => (modelId !== undefined && effort ? effort.resolve(modelId) : NO_REASONING),
    [effort],
  )

  // Build the flat, grouped, filtered row list.
  const rows: Row[] = useMemo(() => {
    const q = query.trim().toLowerCase()
    const match = (id: string, name?: string) =>
      !q || id.toLowerCase().includes(q) || (name?.toLowerCase().includes(q) ?? false)

    // Recents that aren't already in the model list (dedupe by id).
    const modelIds = new Set(options.models.map((m) => m.id))
    const recents = options.recents.filter((id) => id && !modelIds.has(id) && match(id))
    const models = options.models.filter((m) => match(m.id, m.displayName))

    const result: Row[] = []

    if (recents.length > 0) {
      recents.forEach((id, i) => {
        result.push({
          key: `recent:${id}`,
          modelId: id,
          label: id,
          heading: i === 0 ? t('newSession.recentHeading') : undefined,
          active: current === id,
        })
      })
    }

    // When the session has no explicit model, mark the server's default
    // (config.modelList[0], reported by the hook) as selected — this is the
    // same id the server pins on create, so the two stay in lockstep. Fall
    // back to the first listed model only if the default is unknown (e.g.
    // /config hasn't resolved yet).
    if (models.length > 0) {
      models.forEach((m, i) => {
        const hasName = !!m.displayName && m.displayName !== m.id
        result.push({
          key: `model:${m.id}`,
          modelId: m.id,
          label: m.displayName || m.id,
          sub: hasName ? m.id : undefined,
          heading: i === 0 ? t('newSession.modelsHeading') : undefined,
          active: current ? current === m.id : m.id === defaultId,
        })
      })
    }

    // Custom row: search term that exactly matches nothing known.
    const raw = query.trim()
    if (raw) {
      const known = modelIds.has(raw) || options.recents.includes(raw)
      if (!known) {
        result.push({
          key: 'custom',
          modelId: raw,
          label: t('newSession.useModel', { model: raw }),
          sub: t('newSession.custom'),
          active: false,
        })
      }
    }

    return result
  }, [query, options, current, defaultId, t])

  // Measure after layout and nudge inward to stay in the viewport.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const nx = Math.min(anchor.x, vw - rect.width - 4)
    const anchorY = placement === 'above' ? anchor.y - rect.height : anchor.y
    const ny = Math.min(anchorY, vh - rect.height - 4)
    setPos({ x: Math.max(4, nx), y: Math.max(4, ny) })
    // The picker is a <body> child, so it sits outside the panel it belongs
    // to — stamp the owner off the clicked chip's panel.
    markPortaledSurface(el, anchor.source?.closest(PANEL_SELECTOR) ?? null)
  }, [anchor.x, anchor.y, anchor.source, placement, rows.length])

  /** The selection a model shows (the flyout's checked row): the staged pick,
   *  else the session's explicit level for the current model, else Default. */
  const selectionOf = useCallback(
    (modelId: string): EffortSelection => {
      const pick = staged[modelId]
      if (pick !== undefined) return pick
      return modelId === current && effort?.current !== undefined ? effort.current : null
    },
    [staged, current, effort],
  )

  /** Display label of the level a model would run with: the explicit/staged
   *  choice, else the model's declared default, else the localized Default. */
  const levelLabelOf = useCallback(
    (modelId: string) => {
      const reasoning = reasoningOf(modelId)
      const selection = selectionOf(modelId)
      const id = selection === null ? reasoning.defaultEffort : selection
      if (id === undefined) return t('newSession.effortDefault')
      return reasoning.efforts.find((option) => option.id === id)?.name ?? id
    },
    [reasoningOf, selectionOf, t],
  )

  /** Picking a row commits the model with its STAGED level, else its default
   *  (no explicit level — the model's declared default applies). */
  const commitModel = useCallback(
    (modelId: string) => {
      onSelect(modelId, staged[modelId] ?? undefined)
    },
    [onSelect, staged],
  )

  const commitEffort = useCallback(
    (modelId: string, choice: EffortSelection) => {
      onSelect(modelId, choice ?? undefined)
    },
    [onSelect],
  )

  // Hover only moves the highlight; arrow keys and the query reset also scroll
  // the selected row into view (see useListSelection).
  const { activeIndex, hover, reset, handleKeyDown } = useListSelection({
    count: rows.length,
    getRow: (i) => listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`),
    onActivate: (i) => {
      const row = rows[i]
      if (row) commitModel(row.modelId)
    },
  })

  const litRow = rows[activeIndex]
  const litModel = litRow?.modelId
  const litReasoning = reasoningOf(litModel)
  const hasLitEffort = litReasoning.efforts.length > 0
  const litSelection = litModel !== undefined ? selectionOf(litModel) : null
  const litContextWindow = litModel !== undefined ? contextWindows?.[litModel] : undefined
  const litContextLabel = litContextWindow !== undefined
    ? t('newSession.contextWindow', { size: formatContextSize(litContextWindow) })
    : undefined

  // ←/→ step the lit model's effort through Default + its levels, staging the
  // pick until Enter or a click commits it.
  const stepEffort = (delta: 1 | -1) => {
    if (litModel === undefined || !hasLitEffort) return
    const next = cycleEffortLevel(
      litSelection ?? undefined,
      litReasoning.efforts.map((option) => option.id),
      delta,
    )
    setStaged((prev) => ({ ...prev, [litModel]: next ?? null }))
  }

  const onPickerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    // Ctrl/⌘+T cycles the lit model's effort (staged like ←/→) and never
    // falls through to the browser's new-tab shortcut while the picker owns
    // the keyboard. The owning panel skips its own Ctrl+T cycle while this
    // dropdown is open.
    if (isEffortCycleShortcut(event.nativeEvent)) {
      event.preventDefault()
      event.stopPropagation()
      if (!disabled) stepEffort(1)
      return
    }
    // A disabled picker is inert (no staging, navigation or activation), but
    // Escape/outside-press dismissal stays live so the user can never get trapped.
    if (disabled) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      // With a query typed, the arrows move the caret until ↑/↓ navigated the
      // results (opencode's rule); otherwise they step the lit model's effort.
      // A model without reasoning levels leaves the keys alone.
      if (query.trim() !== '' && !navigated) return
      if (litModel === undefined || !hasLitEffort) return
      event.preventDefault()
      stepEffort(event.key === 'ArrowRight' ? 1 : -1)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setNavigated(true)
    handleKeyDown(event)
  }

  // Measure after layout and place the flyout beside the lit row: to the
  // card's right when it fits, else to its left, else slid inward over the
  // card. Offsets are relative to the card (the flyout's positioned ancestor):
  // the list is static, so the row's offsetTop is already relative to the card
  // and only the list's scroll offset is subtracted. offsetTop ignores
  // transforms, so the flyout lands level with the row even while the card's
  // enter scale is still settling.
  const positionFlyout = useCallback(() => {
    const card = ref.current
    const list = listRef.current
    const rowEl = list?.querySelector<HTMLElement>(`[data-row="${activeIndex}"]`)
    if (!card || !list || !rowEl) return
    const d = card.getBoundingClientRect()
    const fw = flyoutRef.current?.offsetWidth ?? 176
    const fh = flyoutRef.current?.offsetHeight ?? 0
    const side: 'left' | 'right' | 'over' = d.right + 6 + fw <= window.innerWidth - 8
      ? 'right'
      : d.left - 6 - fw >= 8 ? 'left' : 'over'
    // Keep the flyout inside the viewport vertically: its top follows the lit
    // row, clamped to the card's top and to the viewport's bottom edge.
    const maxTop = Math.max(0, window.innerHeight - 8 - fh - d.top)
    const top = Math.min(Math.max(rowEl.offsetTop - list.scrollTop, 0), maxTop)
    setFlyoutPos((prev) => (prev.top === top && prev.side === side ? prev : { top, side }))
  }, [activeIndex])

  useLayoutEffect(() => {
    if (!hasLitEffort) return
    positionFlyout()
    const onResize = () => positionFlyout()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [hasLitEffort, activeIndex, query, rows.length, staged, positionFlyout])

  // The list grows/shrinks as the query filters; tween its height instead of
  // jumping (same measure contract as before — the ceiling is the card cap).
  const measureListHeight = useCallback(() => {
    const list = listRef.current
    const content = listContentRef.current
    const card = list?.closest('.model-picker') as HTMLElement | null
    if (!list || !content || !card) return null
    return measureCappedContentHeight(list, content, card)
  }, [])
  useAutoHeightTransition(listRef, `${query}|${rows.length}`, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  // Esc closes via the shared escape stack, so it wins over the chat panel's
  // handlers and never closes the panel beneath this popover. Must be called
  // BEFORE the autofocus layout effect below: this picker renders via
  // createPortal on body (see the return below), so it is not a DOM descendant
  // of any parent trap, and unless this entry is registered first a parent
  // trap's focusin re-guard sees isFocusInsideOtherOverlay=false and steals
  // focus back — and the Escape dispatch then resolves by containment to the
  // parent layer instead of this popover.
  const isPresent = useIsPresent()
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    getContainer: () => ref.current,
    onDismiss: onClose,
    onEscape: onClose,
  })

  // Focus the search input on open.
  useLayoutEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Outside-click dismissal (Escape is owned by the shared stack above).
  // No trigger: this picker's chip only opens it (see ChatPanel), so a press
  // on the chip is an ordinary outside press.
  useOutsideMouseDown({ ref, onClose, surfaceId })

  const onQueryChange = (value: string) => {
    setQuery(value)
    setNavigated(false)
    reset()
  }

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
        <motion.div
          ref={ref}
          className="model-picker model-picker-seat"
          style={{ left: pos.x, top: pos.y }}
          role="dialog"
          aria-label={t('newSession.selectModel')}
          initial={popover.initial}
          animate={popover.animate}
          exit={popover.exit}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={onPickerKeyDown}
        >
          <SearchField
            value={query}
            onChange={onQueryChange}
            placeholder={t('newSession.searchModelsPlaceholder')}
            ariaLabel={t('newSession.searchModels')}
            wrapperClassName="model-picker-search"
            inputClassName="model-picker-input"
            inputRef={inputRef}
            iconSize={14}
            showClear={false}
            disabled={disabled}
            ariaControls={listId}
            ariaActiveDescendant={litRow ? `${listId}-row-${activeIndex}` : undefined}
            ariaAutocomplete="list"
          />
          <div className="model-picker-list" ref={listRefMerged} role="listbox" id={listId} aria-label={t('newSession.selectModel')} onScroll={positionFlyout}>
            <div className="model-picker-list-content" ref={listContentRef} role="presentation">
              {rows.length === 0 && <div className="model-picker-empty">{t('palette.noMatches')}</div>}
              {rows.map((row, i) => {
                const lit = i === activeIndex
                const rowReasoning = reasoningOf(row.modelId)
                const rowHasEffort = rowReasoning.efforts.length > 0
                return (
                  <div key={row.key}>
                    {row.heading !== undefined && (
                      <div className="model-picker-heading">{row.heading}</div>
                    )}
                    <button
                      type="button"
                      id={`${listId}-row-${i}`}
                      data-row={i}
                      className={`model-picker-item${lit ? ' selected' : ''}${row.active ? ' active' : ''}`}
                      role="option"
                      aria-selected={row.active}
                      disabled={disabled}
                      onMouseEnter={() => hover(i)}
                      onClick={() => commitModel(row.modelId)}
                    >
                      <span className="model-picker-item-check">
                        {row.active && <IconCheck size={14} aria-hidden />}
                      </span>
                      <span className="model-picker-item-text">
                        <span className="model-picker-item-label">{row.label}</span>
                        {row.sub && <span className="model-picker-item-sub">{row.sub}</span>}
                      </span>
                      {lit && rowHasEffort && (
                        <span className="model-picker-item-effort" aria-hidden>
                          <span>{levelLabelOf(row.modelId)}</span>
                          <IconChevronRight size={14} />
                        </span>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
          {litModel !== undefined && hasLitEffort && (
            <div
              ref={flyoutRef}
              className="ctx-menu model-picker-flyout"
              role="menu"
              aria-label={t('newSession.effortMenu')}
              data-side={flyoutPos.side}
              style={{ top: flyoutPos.top }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="ctx-menu-item"
                role="menuitemradio"
                aria-checked={litSelection === null}
                disabled={disabled}
                onClick={() => commitEffort(litModel, null)}
              >
                <span className="ctx-menu-label">{t('newSession.effortDefault')}</span>
                {litSelection === null && <IconCheck className="ctx-menu-check" size={14} aria-hidden />}
              </button>
              {litReasoning.efforts.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="ctx-menu-item"
                  role="menuitemradio"
                  aria-checked={litSelection === option.id}
                  disabled={disabled}
                  onClick={() => commitEffort(litModel, option.id)}
                >
                  <span className="ctx-menu-label">{option.name}</span>
                  {litSelection === option.id && <IconCheck className="ctx-menu-check" size={14} aria-hidden />}
                </button>
              ))}
              {litContextLabel !== undefined && (
                <>
                  <div className="model-picker-flyout-sep" role="presentation" />
                  <div className="model-picker-flyout-details">
                    {litModel}
                    <br />
                    {litContextLabel}
                  </div>
                </>
              )}
            </div>
          )}
        </motion.div>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
