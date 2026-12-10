// Searchable agent dropdown anchored to the composer-shelf persona chip.
//
// The model picker's sibling: same search field, filtered listbox, keyboard
// navigation, viewport clamp and portal. Rows are the Default pseudo-agent
// (no persona) plus the enabled custom agents. The Default row is deliberately
// never filtered away — it is the way back from any search.

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, useIsPresent } from 'motion/react'
import type { StoredAgentDefinition } from '../types'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useListSelection } from '../hooks/useListSelection'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { PANEL_SELECTOR, markPortaledSurface } from '../theme'
import { useMergedRef } from '../utils/mergedRef'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { usePopoverMotion } from '../utils/transitions'
import { IconCheck } from './icons/ToolIcons'
import { SearchField } from './SearchField'
import { useT } from '../i18n/useT'

interface Props {
  /** Client-coordinate anchor (the chip's top-left for 'above'). `source` is
   *  the clicked chip; the portal needs it to stamp the owning panel. */
  anchor: { x: number; y: number; source: Element | null }
  placement?: 'above' | 'below'
  /** The session's current main-thread agent; null = no persona (Default). */
  current: string | null
  /** Enabled custom agents. Disabled ones are not offered (the server 400s). */
  agents: readonly StoredAgentDefinition[]
  disabled?: boolean
  onSelect: (name: string | null) => void
  onClose: () => void
  /** Opens the global Agents settings tab from the empty state. Absent in
   *  hosts that cannot reach global settings (tests, embedded surfaces). */
  onCreateAgent?: () => void
}

interface Row {
  key: string
  label: string
  sub?: string
  heading?: string
  active: boolean
  select: () => void
}

export function AgentPicker({
  anchor,
  placement = 'above',
  current,
  agents,
  disabled,
  onSelect,
  onClose,
  onCreateAgent,
}: Props) {
  const t = useT('chat')
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listRefMerged = useMergedRef(listRef, setListOs)
  const [query, setQuery] = useState('')
  const [pos, setPos] = useState<{ x: number; y: number }>(anchor)
  const { popover } = usePopoverMotion()

  const visibleAgents = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return agents
    return agents.filter(
      (a) => a.name.toLowerCase().includes(q) || (a.description ?? '').toLowerCase().includes(q),
    )
  }, [agents, query])

  const rows: Row[] = useMemo(() => {
    const result: Row[] = [
      {
        key: 'default',
        label: t('panel.persona.noneOption'),
        sub: t('panel.persona.defaultDesc'),
        active: current == null,
        select: () => onSelect(null),
      },
    ]
    visibleAgents.forEach((agent, index) => {
      result.push({
        key: `agent:${agent.name}`,
        label: agent.name,
        sub: agent.description || undefined,
        heading: index === 0 ? t('panel.persona.groupAgents') : undefined,
        active: current === agent.name,
        select: () => onSelect(agent.name),
      })
    })
    return result
  }, [current, onSelect, t, visibleAgents])

  const empty = agents.length === 0
    ? { title: t('panel.persona.empty'), hint: t('panel.persona.emptyHint') }
    : visibleAgents.length === 0 && query.trim() !== ''
      ? { title: t('panel.persona.noMatches'), hint: undefined }
      : null

  const { activeIndex, hover, reset, handleKeyDown } = useListSelection({
    count: rows.length,
    getRow: (i) => listRef.current?.querySelector<HTMLElement>(`[data-row="${i}"]`),
    onActivate: (i) => {
      rows[i]?.select()
    },
  })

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
    markPortaledSurface(el, anchor.source?.closest(PANEL_SELECTOR) ?? null)
  }, [anchor.x, anchor.y, anchor.source, placement, rows.length])

  const measureListHeight = useCallback(() => {
    const list = listRef.current
    const content = listContentRef.current
    const card = list?.closest('.agent-picker') as HTMLElement | null
    if (!list || !content || !card) return null
    return measureCappedContentHeight(list, content, card)
  }, [])
  useAutoHeightTransition(listRef, `${query}|${rows.length}|${empty?.title ?? ''}`, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  const isPresent = useIsPresent()
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    getContainer: () => ref.current,
    onDismiss: onClose,
    onEscape: onClose,
  })

  useLayoutEffect(() => {
    inputRef.current?.focus()
  }, [])

  useOutsideMouseDown({ ref, onClose, surfaceId })

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
        <motion.div
          ref={ref}
          className="model-picker agent-picker"
          style={{ left: pos.x, top: pos.y }}
          role="dialog"
          aria-label={t('panel.persona.pickerAria')}
          initial={popover.initial}
          animate={popover.animate}
          exit={popover.exit}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          <SearchField
            value={query}
            onChange={(value) => {
              setQuery(value)
              reset()
            }}
            placeholder={t('panel.persona.searchPlaceholder')}
            ariaLabel={t('panel.persona.search')}
            wrapperClassName="model-picker-search"
            inputClassName="model-picker-input"
            inputRef={inputRef}
            iconSize={14}
            showClear={false}
            disabled={disabled}
            ariaAutocomplete="list"
          />
          <div className="model-picker-list" ref={listRefMerged} role="listbox">
            <div className="model-picker-list-content" ref={listContentRef} role="presentation">
              {rows.map((row, i) => (
                <div key={row.key}>
                  {row.heading !== undefined && (
                    <div className="model-picker-heading">{row.heading}</div>
                  )}
                  <button
                    type="button"
                    data-row={i}
                    className={`model-picker-item${i === activeIndex ? ' selected' : ''}${row.active ? ' active' : ''}`}
                    role="option"
                    aria-selected={i === activeIndex}
                    disabled={disabled}
                    onMouseEnter={() => hover(i)}
                    onClick={() => row.select()}
                  >
                    <span className="model-picker-item-text">
                      <span className="model-picker-item-label">{row.label}</span>
                      {row.sub && <span className="model-picker-item-sub agent-picker-item-desc">{row.sub}</span>}
                    </span>
                    {row.active && <IconCheck size={14} aria-hidden />}
                  </button>
                </div>
              ))}
              {empty && (
                <div className="model-picker-empty agent-picker-empty" role="status">
                  <div>{empty.title}</div>
                  {empty.hint && (agents.length === 0 && onCreateAgent ? (
                    <button
                      type="button"
                      className="agent-picker-empty-action"
                      onClick={() => {
                        onClose()
                        onCreateAgent()
                      }}
                    >
                      {empty.hint}
                    </button>
                  ) : (
                    <div className="agent-picker-empty-hint">{empty.hint}</div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </motion.div>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}