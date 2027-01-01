// @ mention/file/session/action/source picker state machine for Composer.
// Owns the trigger query, candidate rows, async session/catalog lookups and
// settle/drill/dismiss actions; Composer owns the editor and renders the rows.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { TFunction } from '../i18n/useT'
import type { SessionInfo } from '../types'
import type { QuoteCandidate } from './quote-candidates'
import type { RichPromptHandle } from './RichPromptInput'
import type { AtPickerRow } from './at-picker-rows'
import { sessionAtRow } from './at-picker-session-row'
import { openDrillMention } from './composer-helpers'
import { useFileSearch, type FileSearchResult } from '../hooks/useFileSearch'
import { useMentionCatalog } from '../hooks/useMentionCatalog'
import { useMentionSources } from '../hooks/useMentionSources'
import { useMentionSourceCandidates } from '../hooks/useMentionSourceCandidates'
import { api } from '../hooks/useApi'
import { formatFileMention } from '../../shared/file-mention'
import { formatSessionMention } from '../../shared/session-mention'
import { URL_MENTION_PREFIX } from '../../shared/url-mention'
import { formatActionMention } from '../../shared/mention-actions'
import { formatPluginMention } from '../../shared/app-plugins/mention-sources'

export interface UseComposerAtPickerOptions {
  sessionId?: string
  quoteCandidates: readonly QuoteCandidate[]
  editorRef: RefObject<(HTMLDivElement & RichPromptHandle) | null>
  onAddQuote?: (text: string) => boolean | void
  t: TFunction<'chat'>
  tStatus: TFunction<'status'>
}

export function useComposerAtPicker({
  sessionId,
  quoteCandidates,
  editorRef,
  onAddQuote,
  t,
  tStatus,
}: UseComposerAtPickerOptions) {
  const [atPickerOpen, setAtPickerOpen] = useState(false)
  const [atQuery, setAtQuery] = useState('')
  /** The forming word is an open quoted span (`@"…`): restricts to files unless
   *  it is a trailing-slash drill, and drives the drill string's quoting. */
  const [atQuoted, setAtQuoted] = useState(false)
  const [atIndex, setAtIndex] = useState(0)
  /** The query at the last Esc/Shift+Tab dismissal. The picker stays closed
   *  while the query equals this (no flicker on caret restore); the first
   *  different query clears it and reopens. Null = not dismissed. */
  const atDismissedQueryRef = useRef<string | null>(null)
  const fileSearch = useFileSearch(sessionId ?? null, atQuery, atPickerOpen)
  /** Action-mention candidates (`@agent:` / `$skill` / `@plugin:`). Loaded once
   *  per session, up front: the menu would otherwise flash file results for a
   *  bare `@` and then repaint when the catalog lands. */
  const mentionCatalog = useMentionCatalog(sessionId ?? null, sessionId != null)
  /** Plugin mention sources (`@<prefix><id>`, phase 5.3). Same up-front load:
   *  a source's hint row appears on the first `@`, not after a round trip. */
  const mentionSources = useMentionSources(sessionId ?? null, sessionId != null)
  /** Sessions are loaded once per composer lifetime, on the first `@`. A failed
   *  load resets the latch so a later `@` retries; the picker degrades to
   *  file-only rather than blocking on a broken /sessions. */
  const [sessionRows, setSessionRows] = useState<SessionInfo[] | null>(null)
  const sessionsLatchRef = useRef(false)
  useEffect(() => {
    if (!atPickerOpen || sessionsLatchRef.current) return
    sessionsLatchRef.current = true
    let cancelled = false
    void api.get<{ sessions: SessionInfo[] }>('/sessions')
      .then((res) => { if (!cancelled) setSessionRows(res.sessions ?? []) })
      .catch(() => { sessionsLatchRef.current = false; if (!cancelled) setSessionRows(null) })
    return () => { cancelled = true }
  }, [atPickerOpen])

  /** Session candidates: excluding the current one (self-reference buys
   *  nothing), filtered locally by title/cwd.
   *  A quoted span or a trailing-slash drill is a FILE scope, so sessions stay
   *  out of both. The status dot/label comes from the sidebar's own fold (see
   *  sessionAtRow), so it can never disagree with the card. */
  const sessionAtRows = useMemo<AtPickerRow[]>(() => {
    if ((atQuoted && !atQuery.endsWith('/')) || atQuery.endsWith('/')) return []
    const q = atQuery.toLowerCase()
    const rows: AtPickerRow[] = []
    for (const s of sessionRows ?? []) {
      if (q !== '' && !(s.title ?? '').toLowerCase().includes(q) && !(s.cwd ?? '').toLowerCase().includes(q)) continue
      const row = sessionAtRow(s, sessionId, tStatus)
      if (row !== null) rows.push(row)
    }
    return rows
  }, [sessionRows, atQuery, atQuoted, sessionId, tStatus])

  /** The typed-URL affordance (spec §5: sources with no candidate list still
   *  get one synthetic row). It only inserts the `@url:` prefix — pasting the
   *  link is the user's step, and the token stays plain text until send.
   *
   *  Hidden for a bare `@`: that word is the send path (Phase 1 invariant), and
   *  a synthetic row must never become its implicit Enter target. It appears
   *  once the user narrows to it (`@li`, `@url`). */
  const urlAtRows = useMemo<AtPickerRow[]>(() => {
    if (atQuoted || atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    if (q === '' || q.startsWith('url:')) return []
    return 'link'.startsWith(q) || 'url'.startsWith(q) ? [{ kind: 'url' }] : []
  }, [atQuery, atQuoted])

  /** Quote candidates: this transcript's own messages. Same scope rules as
   *  sessions — a quoted span or a trailing-slash drill is a FILE scope. The
   *  row label is a one-line excerpt; `text` is the full passage the chip
   *  will store. */
  const quoteAtRows = useMemo<AtPickerRow[]>(() => {
    if ((atQuoted && !atQuery.endsWith('/')) || atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    return quoteCandidates
      .filter((c) => q === '' || c.text.toLowerCase().includes(q))
      .map((c) => ({
        kind: 'quote' as const,
        id: c.id,
        label: c.excerpt,
        subtitle: c.role === 'user' ? 'You' : 'Assistant',
        text: c.text,
      }))
  }, [quoteCandidates, atQuery, atQuoted])

  /** Action candidates, filtered by the same query the file list gets. A
   *  kind's own prefix (`agent:` / `plugin:`) is stripped before matching, so
   *  `@agent:rev` narrows agents; a skill query has no prefix to strip.
   *  Capped per kind: the menu is a shortcut, not a catalog browser.
   *
   *  Each row carries what the token will DO (phase 7.8): agents are static
   *  because the subagent round is fixed, a skill prefers its own one-line
   *  description, and a plugin prefers its description plus the MCP server names
   *  it ships (7.9) when the server could read them. */
  const actionAtRows = useMemo<AtPickerRow[]>(() => {
    if (atQuoted && !atQuery.endsWith('/')) return []
    const q = atQuery.trim().toLowerCase()
    const hint = (action: 'agent' | 'skill' | 'plugin', name: string): string => {
      if (action === 'agent') return t('composer.at.agentHint')
      if (action === 'skill') {
        return mentionCatalog.skillDescriptions?.[name] ?? t('composer.at.skillHint')
      }
      const parts: string[] = []
      const description = mentionCatalog.pluginDescriptions?.[name]
      if (description !== undefined) parts.push(description)
      // Names only: what the plugin's tools are, never how the host launches
      // them (that stays server-side).
      const servers = mentionCatalog.pluginMcpServers?.[name]
      if (servers !== undefined && servers.length > 0) {
        parts.push(t('composer.at.mcp', { servers: servers.join(', ') }))
      }
      return parts.length === 0 ? t('composer.at.pluginHint') : parts.join(' · ')
    }
    const pick = (action: 'agent' | 'skill' | 'plugin', names: string[], prefix: string | null): AtPickerRow[] => {
      const otherPrefix =
        (action !== 'agent' && q.startsWith('agent:')) || (action !== 'plugin' && q.startsWith('plugin:'))
      if (otherPrefix) return []
      const needle = prefix !== null && q.startsWith(prefix) ? q.slice(prefix.length) : q
      return names
        .filter((name) => needle === '' || name.toLowerCase().includes(needle))
        .slice(0, 12)
        .map((name) => ({ kind: 'action' as const, action, name, hint: hint(action, name) }))
    }
    return [
      ...pick('agent', mentionCatalog.agents, 'agent:'),
      ...pick('skill', mentionCatalog.skills, null),
      ...pick('plugin', mentionCatalog.plugins, 'plugin:'),
    ]
  }, [atQuery, atQuoted, mentionCatalog, t])

  /** Which plugin source (if any) the query addresses: `@jira:PRO` is the
   *  `jira:` source with the query `PRO`. A quoted span stays file-only, same
   *  as every other non-file family. */
  const activeSource = useMemo(() => {
    if (atQuoted && !atQuery.endsWith('/')) return null
    const q = atQuery.trim().toLowerCase()
    return mentionSources.find((source) => q.startsWith(source.prefix)) ?? null
  }, [atQuery, atQuoted, mentionSources])
  const sourceQuery = activeSource === null ? '' : atQuery.trim().slice(activeSource.prefix.length)
  const sourceCandidates = useMentionSourceCandidates(
    sessionId ?? null,
    activeSource?.id ?? null,
    sourceQuery,
  )

  /** Candidates for the active plugin source, in the plugin's own order. */
  const sourceAtRows = useMemo<AtPickerRow[]>(() => {
    if (activeSource === null) return []
    return sourceCandidates.items.map((item) => ({
      kind: 'source' as const,
      sourceId: activeSource.id,
      prefix: activeSource.prefix,
      title: activeSource.title,
      id: item.id,
      label: item.label,
      ...(item.description === undefined ? {} : { description: item.description }),
    }))
  }, [activeSource, sourceCandidates.items])

  /** One `@<prefix>` hint per source, ONLY on a bare `@`: the hint is how a
   *  source becomes discoverable without calling it on every keystroke. */
  const sourceHintRows = useMemo<AtPickerRow[]>(() => {
    if (atQuery.trim() !== '') return []
    return mentionSources.map((source) => ({
      kind: 'sourceHint' as const,
      sourceId: source.id,
      prefix: source.prefix,
      title: source.title,
    }))
  }, [atQuery, mentionSources])

  /** The picker's flat render/nav order: quotes, sessions, action candidates,
   *  plugin-source hints, folders, files, then the synthetic link row. A typed
   *  action or source prefix owns the menu. An open quoted span that is not a
   *  trailing-slash drill restricts to files. The keyboard-selected index
   *  resolves against THIS order (CommandPicker parity). */
  const atRows = useMemo<AtPickerRow[]>(() => {
    // A typed action prefix is an action-only menu: file results for the
    // literal `agent:` prefix would shadow the candidates the user is after.
    const q = atQuery.trim().toLowerCase()
    if (q.startsWith('agent:') || q.startsWith('plugin:')) return actionAtRows
    // A typed source prefix likewise owns the menu: `@jira:PRO` must not list
    // files whose names happen to contain it.
    if (activeSource !== null) return sourceAtRows
    const visible = atQuoted && !atQuery.endsWith('/')
      ? fileSearch.results.filter((r) => !r.dir)
      : fileSearch.results
    const fileRows: AtPickerRow[] = [
      ...visible.filter((r) => r.dir),
      ...visible.filter((r) => !r.dir),
    ].map((result) => ({ kind: 'file', result }))
    return [...quoteAtRows, ...sessionAtRows, ...actionAtRows, ...sourceHintRows, ...fileRows, ...urlAtRows]
  }, [fileSearch.results, atQuoted, atQuery, sessionAtRows, quoteAtRows, urlAtRows, actionAtRows, activeSource, sourceAtRows, sourceHintRows])

  // Keep the highlight in range when rows shrink (a typed query narrows the
  // candidate list between keystrokes); Enter must settle what is highlighted.
  // Adjusting during render (guarded) avoids a cascading effect render and
  // resets the stored index so it cannot re-surface when the list grows again.
  if (atIndex >= atRows.length && atIndex !== 0) setAtIndex(0)
  const activeAtIndex = atIndex >= atRows.length ? 0 : atIndex

  /** Settle a candidate: splice the canonical token + a trailing space so the
   *  caret lands past its end and the chip forms immediately (Task 2 gate).
   *  Session tokens are structured (`@[Label](claude-session:…)`) and go through
   *  the same handle splice; the label is display-only.
   *
   *  Quotes become a pending quote CARD in the strip above the editor (the
   *  opencode composer model): the row's `@query` word is removed from the
   *  draft and the passage is added as a card — no inline placeholder token,
   *  no side-map entry. No resolver, no server round-trip.
   *
   *  The link row inserts only the `@url:` prefix — the token stays plain text
   *  (no chip) and the server fetches it at send time. */
  const settleAt = useCallback((row: AtPickerRow) => {
    const h = editorRef.current as unknown as RichPromptHandle | null
    if (!h) return
    if (row.kind === 'quote') {
      if (!onAddQuote) return
      if (onAddQuote(row.text) === false) return
      h.replaceAtWord('')
    } else if (row.kind === 'url') {
      // No trailing space: the paste lands flush against the prefix, which is
      // what the token grammar needs. The at-scan then closes the menu (see
      // onChange's `isUrlMentionWord` guard).
      h.replaceAtWord(URL_MENTION_PREFIX)
    } else if (row.kind === 'session') {
      h.replaceAtWord(formatSessionMention({ id: row.id, label: row.label }) + ' ')
    } else if (row.kind === 'action') {
      // Typed-only token, exactly what the server validates: no chip, and the
      // trailing space lands the caret past the token so the next word types
      // normally.
      h.replaceAtWord(formatActionMention(row.action, row.name) + ' ')
    } else if (row.kind === 'source') {
      // `@<prefix><id>` — the plugin's own token, typed-only (the server
      // resolves it at send time, fail-open to literal).
      h.replaceAtWord(formatPluginMention(row.prefix, row.id) + ' ')
    } else if (row.kind === 'sourceHint') {
      // Prefix only, no trailing space: the user types the id next, and the
      // at-scan keeps the menu open on the now-active source.
      h.replaceAtWord(`@${row.prefix}`)
    } else {
      h.replaceAtWord(formatFileMention(row.result.path, row.result.dir) + ' ')
    }
    setAtPickerOpen(false)
    atDismissedQueryRef.current = null
  }, [onAddQuote, editorRef])

  const confirmAtPicker = useCallback(() => {
    const row = atRows[activeAtIndex]
    if (row) settleAt(row)
  }, [atRows, activeAtIndex, settleAt])

  /** Drill into a folder: splice the editable open `@dir/` form. replaceAtWord
   *  restores the caret and its onChange re-scans it, so the picker stays open
   *  on the drilled directory's listing. An empty path is the root breadcrumb. */
  const drillAtResult = useCallback((r: FileSearchResult) => {
    const h = editorRef.current as unknown as RichPromptHandle | null
    if (!h) return
    h.replaceAtWord(r.path === '' ? '@' : openDrillMention(r.path))
  }, [editorRef])

  const dismissAtPicker = useCallback(() => {
    atDismissedQueryRef.current = atQuery
    setAtPickerOpen(false)
  }, [atQuery])


  return {
    atPickerOpen,
    setAtPickerOpen,
    atQuery,
    setAtQuery,
    setAtQuoted,
    setAtIndex,
    atDismissedQueryRef,
    atRows,
    activeAtIndex,
    fileSearch,
    settleAt,
    confirmAtPicker,
    drillAtResult,
    dismissAtPicker,
  }
}
