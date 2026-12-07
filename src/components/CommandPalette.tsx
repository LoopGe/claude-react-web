// Command palette — a navigation-first palette: a few quick actions, the
// recent conversations (recency-sorted), and full-text message search behind
// a category filter row.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MessageSearchHit, MessageSearchResponse } from '../../shared/search-results.js'
import type { Shortcut } from '../hooks/useKeyboardShortcuts'
import { api } from '../hooks/useApi'
import { useExitPresence } from '../hooks/useExitPresence'
import { useListSelection } from '../hooks/useListSelection'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useMergedRef } from '../utils/mergedRef'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useT } from '../i18n/useT'
import { formatCompactTimestamp } from '../utils/format'
import type { SessionInfo } from '../types'
import { formatCombo } from '../utils/format-combo'
import {
  IconCommand,
  IconCornerDownLeft,
  IconMessageCircle,
  IconQuote,
  IconSearch,
  IconX,
} from './icons/ToolIcons'
import { Overlay } from './Overlay'

interface Props {
  open: boolean
  onClose: () => void
  shortcuts: Shortcut[]
  sessions: SessionInfo[]
  onSelectSession: (id: string) => void
  onSelectMessage: (hit: MessageSearchHit, query: string) => void
  /** Plugin-contributed commands (global, palette-visible) merged into the
   *  Commands section. Built by the app from the plugin registry. */
  pluginCommands?: PaletteItem[]
}

type PaletteSection = 'Commands' | 'Sessions' | 'Messages'

type PaletteFilter = 'all' | 'commands' | 'sessions' | 'messages'

type PaletteLabelKey =
  | 'palette.all'
  | 'palette.commands'
  | 'palette.conversations'
  | 'palette.messages'
  | 'palette.quickActions'
  | 'palette.recentConversations'

const FILTERS: Array<{ id: PaletteFilter; labelKey: PaletteLabelKey }> = [
  { id: 'all', labelKey: 'palette.all' },
  { id: 'commands', labelKey: 'palette.commands' },
  { id: 'sessions', labelKey: 'palette.conversations' },
  { id: 'messages', labelKey: 'palette.messages' },
]

export interface PaletteItem {
  id: string
  section: PaletteSection
  label: string
  /** Right-aligned metadata: a shortcut combo, a plugin name, a match count. */
  hint?: string
  /** Second muted line under the label (cwd, message snippet). */
  detail?: string
  /** Epoch ms rendered at the row's right edge (conversation / message rows). */
  timestamp?: number
  /** Extra search text the visible columns don't carry — the shortcut's raw
   *  combo ("mod+b") whose rendered hint is the formatted form ("Ctrl+B"). */
  search?: string
  /** True for the idle palette's curated quick actions (see Shortcut). */
  primary?: boolean
  action: () => void
}

function messageLabel(hit: MessageSearchHit): string {
  return hit.sessionTitle || hit.sessionId.slice(0, 12)
}

function matchesQuery(item: PaletteItem, q: string): boolean {
  return (
    item.label.toLowerCase().includes(q) ||
    (item.hint?.toLowerCase().includes(q) ?? false) ||
    (item.detail?.toLowerCase().includes(q) ?? false) ||
    (item.search?.toLowerCase().includes(q) ?? false)
  )
}

/** Per-section chrome and labels. The label flips when the section is a
 *  search result ("Quick actions" only names the curated idle set). */
const SECTION_META: Record<
  PaletteSection,
  { idleLabelKey: PaletteLabelKey; resultLabelKey: PaletteLabelKey; bubble: string; icon: () => ReactNode }
> = {
  Commands: {
    idleLabelKey: 'palette.quickActions',
    resultLabelKey: 'palette.commands',
    bubble: '',
    icon: () => <IconCommand size={14} />,
  },
  Sessions: {
    idleLabelKey: 'palette.recentConversations',
    resultLabelKey: 'palette.conversations',
    bubble: ' palette-item-icon-bubble',
    icon: () => <IconMessageCircle size={14} />,
  },
  Messages: {
    idleLabelKey: 'palette.messages',
    resultLabelKey: 'palette.messages',
    bubble: ' palette-item-icon-neutral',
    icon: () => <IconQuote size={14} />,
  },
}

/** Last-activity epoch for recency ordering / display. */
function activityOf(session: SessionInfo): number {
  return session.lastActivityAt ?? session.createdAt
}

export function CommandPalette({ open, onClose, shortcuts, sessions, onSelectSession, onSelectMessage, pluginCommands }: Props) {
  const t = useT('nav')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PaletteFilter>('all')
  const [messageHits, setMessageHits] = useState<MessageSearchHit[]>([])
  const [messageSearchLoading, setMessageSearchLoading] = useState(false)
  const [messageSearchError, setMessageSearchError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listRefMerged = useMergedRef(listRef, setListOs)
  // <Overlay variant="palette"> owns the focus trap + restore (opened from the
  // toolbar / Mod+K, closed by Esc / pick / backdrop) and the escape-stack
  // registration. Without restore, focus fell to <body> on close, stranding
  // keyboard users.
  const presence = useExitPresence(open)
  const trimmedQuery = query.trim()

  // Actions: every described shortcut (the idle view narrows to palettePrimary
  // ones), then plugin-contributed commands.
  const commandItems: PaletteItem[] = useMemo(() => {
    const result: PaletteItem[] = []
    for (const shortcut of shortcuts) {
      if (!shortcut.description || shortcut.paletteHidden) continue
      result.push({
        id: `shortcut:${shortcut.combo}`,
        section: 'Commands',
        label: shortcut.description,
        hint: formatCombo(shortcut.combo),
        // The raw combo so typing "mod+b" finds Toggle sidebar even though the
        // row prints the formatted "Ctrl+B".
        search: shortcut.combo,
        primary: shortcut.palettePrimary === true,
        // Prefer the unguarded palette action: the keydown handler may carry
        // modal-suppression gates that would no-op here (the palette is itself
        // a modal). Falls back to the handler for ordinary shortcuts.
        action: shortcut.paletteAction
          ? () => shortcut.paletteAction!()
          : () => shortcut.handler(new KeyboardEvent('keydown')),
      })
    }
    // Plugin commands stay visible in the idle quick actions — installing a
    // plugin is an explicit opt-in, so its global commands belong on the root
    // surface rather than only behind a search.
    for (const cmd of pluginCommands ?? []) {
      result.push({
        ...cmd,
        id: cmd.id.startsWith('plugin:') ? cmd.id : `plugin:${cmd.id}`,
        primary: true,
      })
    }
    return result
  }, [shortcuts, pluginCommands])

  // Conversations: recency-sorted, side chats included — the palette lists
  // every session and can jump to any of them. The id rides `search` so an
  // id fragment finds a titled session.
  const sessionItems: PaletteItem[] = useMemo(
    () =>
      [...sessions]
        .sort((a, b) => activityOf(b) - activityOf(a))
        .map((session) => ({
          id: `session:${session.id}`,
          section: 'Sessions',
          label: session.title || session.id.slice(0, 12),
          detail: session.cwd,
          search: session.id,
          timestamp: activityOf(session),
          action: () => onSelectSession(session.id),
        })),
    [sessions, onSelectSession],
  )

  const messageSearchable = filter === 'all' || filter === 'messages'
  useEffect(() => {
    if (!open || trimmedQuery.length < 2 || !messageSearchable) {
      return
    }

    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setMessageSearchLoading(true)
      setMessageSearchError(false)
      void api
        .get<MessageSearchResponse>(`/search/messages?q=${encodeURIComponent(trimmedQuery)}&limit=20`, {
          signal: controller.signal,
          timeoutMs: 10_000,
        })
        .then((res) => {
          if (!controller.signal.aborted) setMessageHits(res.hits)
        })
        .catch((err) => {
          if (controller.signal.aborted) return
          console.warn('[command-palette] message search failed:', err)
          setMessageHits([])
          setMessageSearchError(true)
        })
        .finally(() => {
          if (!controller.signal.aborted) setMessageSearchLoading(false)
        })
    }, 180)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, trimmedQuery, messageSearchable])

  const idleView = filter === 'all' && trimmedQuery.length === 0
  const q = trimmedQuery.toLowerCase()

  const filtered = useMemo(() => {
    const rows: PaletteItem[] = []
    if (filter === 'all' || filter === 'commands') {
      let commands = commandItems
      if (q) commands = commands.filter((item) => matchesQuery(item, q))
      // The idle palette stays navigation-first: only the curated quick
      // actions; the Commands filter (or a query) reveals the full list.
      else if (filter === 'all') commands = commands.filter((item) => item.primary === true)
      rows.push(...commands)
    }
    if (filter === 'all' || filter === 'sessions') {
      rows.push(...(q ? sessionItems.filter((item) => matchesQuery(item, q)) : sessionItems))
    }
    if ((filter === 'all' || filter === 'messages') && trimmedQuery.length >= 2) {
      rows.push(
        ...messageHits.map((hit): PaletteItem => ({
          id: `message:${hit.id}`,
          section: 'Messages',
          label: messageLabel(hit),
          hint:
            hit.matchCount > 1
              ? t('palette.matches', { count: hit.matchCount })
              : t('palette.oneMatch'),
          detail: hit.snippet,
          timestamp: hit.lastModified,
          action: () => onSelectMessage(hit, trimmedQuery),
        })),
      )
    }
    return rows
  }, [filter, commandItems, sessionItems, messageHits, onSelectMessage, trimmedQuery, q, t])

  // Hover only moves the highlight; arrow keys and the open/query resets also
  // scroll the selected row into view (see useListSelection). Tab is left to
  // the Overlay's focus trap: option rows are tabIndex -1, so Tab reaches the
  // close button and the filter chips before wrapping back to the input.
  const { activeIndex, hover, reset, handleKeyDown } = useListSelection({
    count: filtered.length,
    getRow: (i) => listRef.current?.querySelectorAll<HTMLElement>('[data-palette-option]')[i],
    onActivate: (i) => {
      filtered[i]?.action()
      onClose()
    },
  })

  // The list grows/shrinks as the query filters and the async message search
  // lands; tween its height instead of jumping. The measure caps at the card
  // ceiling (pin-independent) so a short list does not overshoot and snap. The
  // observer watches the content-sized wrapper; the key also drives the tween
  // without ResizeObserver.
  const measureListHeight = useCallback(() => {
    const list = listRef.current
    const content = listContentRef.current
    const card = list?.closest('.palette') as HTMLElement | null
    if (!list || !content || !card) return null
    return measureCappedContentHeight(list, content, card)
  }, [])
  useAutoHeightTransition(listRef, `${trimmedQuery}|${filter}|${filtered.length}|${messageSearchLoading}|${messageSearchError}`, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  /* eslint-disable react-hooks/set-state-in-effect -- intentional UI reset on open */
  useLayoutEffect(() => {
    if (open) {
      setQuery('')
      setFilter('all')
      reset()
      setMessageHits([])
      setMessageSearchLoading(false)
      setMessageSearchError(false)
    }
  }, [open, reset])
  /* eslint-enable react-hooks/set-state-in-effect */

  useLayoutEffect(() => {
    if (presence.shouldRender) inputRef.current?.focus()
  }, [presence.shouldRender])

  if (!presence.shouldRender) return null

  let lastSection: PaletteSection | null = null
  const showSearching = messageSearchable && trimmedQuery.length >= 2 && messageSearchLoading && messageHits.length === 0
  const showSearchError = messageSearchable && trimmedQuery.length >= 2 && messageSearchError && messageHits.length === 0
  const emptyHint =
    filter === 'messages' && trimmedQuery.length < 2
      ? t('palette.typeToSearch')
      : t('palette.noMatches')

  return (
    <Overlay
      variant="palette"
      ariaLabel={t('palette.aria')}
      open={open}
      onClose={onClose}
      onKeyDown={handleKeyDown}
      trapFocus
      restoreFocus
    >
        <div className="palette-search">
          <div className="palette-search-field">
            <span className="palette-search-icon" aria-hidden>
              <IconSearch size={16} />
            </span>
            <input
              ref={inputRef}
              className="palette-input"
              type="text"
              placeholder={t('palette.placeholder')}
              value={query}
              onChange={(e) => { setQuery(e.target.value); reset() }}
              aria-label={t('palette.searchAria')}
              aria-autocomplete="list"
              aria-controls="palette-list"
              aria-activedescendant={filtered[activeIndex] ? `palette-item-${activeIndex}` : undefined}
            />
          </div>
          <button className="icon-btn" type="button" aria-label={t('action.close')} onClick={onClose}>
            <IconX size={16} />
          </button>
        </div>
        <div
          className="palette-filters"
          role="group"
          aria-label={t('palette.filterAria')}
        >
          {FILTERS.map(({ id, labelKey }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              className={`palette-filter${filter === id ? ' active' : ''}`}
              onClick={() => { setFilter(id); reset() }}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
        <div className="palette-list" ref={listRefMerged} id="palette-list" role="listbox">
          <div className="palette-list-content" ref={listContentRef} role="presentation">
          {filtered.length === 0 && !showSearching && !showSearchError && (
            <div className="palette-empty">{emptyHint}</div>
          )}
          {filtered.map((item, index) => {
            const showSection = item.section !== lastSection
            lastSection = item.section
            const meta = SECTION_META[item.section]
            return (
              <div key={item.id}>
                {showSection && (
                  <div className="palette-section-label">
                    {t(idleView ? meta.idleLabelKey : meta.resultLabelKey)}
                  </div>
                )}
                <button
                  id={`palette-item-${index}`}
                  className={`palette-item${index === activeIndex ? ' selected' : ''}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  data-palette-option="true"
                  tabIndex={-1}
                  onMouseEnter={() => hover(index)}
                  onClick={() => { item.action(); onClose() }}
                >
                  <span className={`palette-item-icon${meta.bubble}`} aria-hidden>
                    {meta.icon()}
                  </span>
                  <span className="palette-item-main">
                    <span className="palette-item-label truncate">{item.label}</span>
                    {item.detail && <span className="palette-item-detail truncate">{item.detail}</span>}
                  </span>
                  {item.hint && <span className="palette-item-hint">{item.hint}</span>}
                  {item.timestamp != null && (
                    <span className="palette-item-hint palette-item-time">
                      {formatCompactTimestamp(item.timestamp)}
                    </span>
                  )}
                  <span className={`palette-item-enter${index === activeIndex ? ' visible' : ''}`} aria-hidden>
                    <IconCornerDownLeft size={13} />
                  </span>
                </button>
              </div>
            )
          })}
          {showSearching && (
            <div className="palette-empty">{t('palette.searchingMessages')}</div>
          )}
          {showSearchError && (
            <div className="palette-empty">{t('palette.messageSearchFailed')}</div>
          )}
          </div>
        </div>
    </Overlay>
  )
}