// Side-panel Context page: a structured context-window inspector modeled on
// opencode's Context tab: header ring + rail, proportional map, temporal strip,
// granular ledger with item drill-down, and the Raw context modal.
//
// Dock-rendered (like OverviewPage / FilesPage), not a Chat-owned slot: every
// number comes from the session store's WS-pushed lite snapshot plus the
// on-demand detailed REST fetch, so no Chat state needs to be lifted.
// Mount == shown; the detailed fetch fires when the tab opens (short TTL cache,
// signature-driven debounced refresh while live, manual refresh bypasses it).

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionInfo } from '../types'
import type { ContextItem } from '../../shared/context-usage'
import { isContextBucketId, type ContextBucketId } from '../../shared/context-usage'
import { useSessionField } from '../session-store/selectors'
import { useDetailedContextUsage } from '../hooks/useDetailedContextUsage'
import { useT } from '../i18n/useT'
import { buildContextView } from '../utils/context-view'
import { SMALL_BUCKET_SHARE } from '../utils/context-treemap'
import { formatTokens } from '../utils/format'
import { SideCard } from './SideCard'
import { ContextHeader, type ContextTimeMode } from './context/ContextHeader'
import type { ContextFocusId } from './context/ContextRail'
import { ContextMap } from './context/ContextMap'
import { ContextTemporal } from './context/ContextTemporal'
import { ContextLedger } from './context/ContextLedger'
import type { RawTarget } from './context/ContextRawModal'
import { CONTEXT_VIEW_STORAGE_PREFIX } from '../storage/registry'

// The raw-context drill-down is a modal opened from a single row; keep its
// chunk (and JSON tree) out of the ContextPage chunk until then.
const ContextRawModal = lazy(() =>
  import('./context/ContextRawModal').then((m) => ({ default: m.ContextRawModal })),
)

interface HotState {
  selected: ContextFocusId | null
  timeMode: ContextTimeMode
}

const HOT_PREFIX = CONTEXT_VIEW_STORAGE_PREFIX
const hotFallback = new Map<string, HotState>()

function loadHot(sessionId: string): HotState {
  let parsed: unknown = null
  try {
    const raw = sessionStorage.getItem(HOT_PREFIX + sessionId)
    if (raw) parsed = JSON.parse(raw)
  } catch {
    parsed = hotFallback.get(sessionId) ?? null
  }
  const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : null
  const selectedRaw = record?.selected
  const selected: ContextFocusId | null =
    typeof selectedRaw === 'string' && (isContextBucketId(selectedRaw) || selectedRaw === '__small' || selectedRaw === 'unattributed')
      ? selectedRaw
      : null
  const timeRaw = record?.timeMode
  const timeMode: ContextTimeMode = timeRaw === 'total' || timeRaw === 'cache' ? timeRaw : 'added'
  return { selected, timeMode }
}

function saveHot(sessionId: string, state: HotState): void {
  try {
    sessionStorage.setItem(HOT_PREFIX + sessionId, JSON.stringify(state))
  } catch {
    hotFallback.set(sessionId, state)
  }
}

function downloadJson(filename: string, value: unknown): void {
  try {
    const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch {
    // Download is best-effort (embedded/minimal hosts may refuse blob URLs).
  }
}

export function ContextPage({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const live = session.running === true
  const lite = useSessionField(session.id, 'contextUsage')
  const refreshSignature = useMemo(
    () =>
      [
        lite?.totalTokens ?? '',
        lite?.maxTokens ?? '',
        lite?.rawMaxTokens ?? '',
        lite?.model ?? '',
        lite?.autoCompactThreshold ?? '',
        session.running ? '1' : '0',
      ].join('|'),
    [lite?.totalTokens, lite?.maxTokens, lite?.rawMaxTokens, lite?.model, lite?.autoCompactThreshold, session.running],
  )
  const { detailed, loading, error, retry } = useDetailedContextUsage(session.id, live, refreshSignature)
  // Live lite fields win over the detailed fetch; structured buckets ride in
  // from the detailed payload (same merge order as SettingsPanel / ContextOrb).
  const usage = useMemo(
    () => (detailed || lite ? { ...detailed, ...lite } : null),
    [detailed, lite],
  )
  const view = useMemo(() => buildContextView(usage), [usage])

  const [hot] = useState(() => loadHot(session.id))
  const [selected, setSelected] = useState<ContextFocusId | null>(hot.selected)
  const [timeMode, setTimeMode] = useState<ContextTimeMode>(hot.timeMode)
  useEffect(() => {
    saveHot(session.id, { selected, timeMode })
  }, [session.id, selected, timeMode])

  const [hover, setHover] = useState<ContextFocusId | null>(null)
  const leaveTimer = useRef<number | null>(null)
  const onHover = useCallback((id: ContextFocusId | null) => {
    if (leaveTimer.current != null) {
      window.clearTimeout(leaveTimer.current)
      leaveTimer.current = null
    }
    if (id !== null) {
      setHover(id)
      return
    }
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null
      setHover(null)
    }, 115)
  }, [])
  useEffect(
    () => () => {
      if (leaveTimer.current != null) window.clearTimeout(leaveTimer.current)
    },
    [],
  )
  const focus = hover ?? selected

  const smallIds = useMemo(
    () => new Set(view.buckets.filter((bucket) => bucket.share < SMALL_BUCKET_SHARE).map((bucket) => bucket.id)),
    [view.buckets],
  )
  const matches = useCallback(
    (bucketId: ContextBucketId, target: ContextFocusId | null): boolean => {
      if (target == null) return false
      if (target === '__small') return smallIds.has(bucketId)
      if (target === 'unattributed') return bucketId === 'unattributed'
      return target === bucketId
    },
    [smallIds],
  )

  const handleSelect = useCallback((id: ContextFocusId) => {
    setSelected((current) => (current === id ? null : id))
  }, [])

  const [rawState, setRawState] = useState<{ open: boolean; target: RawTarget | null }>({
    open: false,
    target: null,
  })
  const openRaw = useCallback(() => {
    if (!live) return
    setRawState({ open: true, target: null })
  }, [live])
  const inspectItem = useCallback(
    (item: ContextItem) => {
      if (!live) return
      setRawState({ open: true, target: { ref: item.ref, label: item.label } })
    },
    [live],
  )
  const openRawAll = useCallback(
    (bucketId?: ContextBucketId) => {
      if (!live) return
      setRawState({ open: true, target: bucketId ? { category: bucketId } : null })
    },
    [live],
  )
  const exportJson = useCallback(() => {
    downloadJson(`context-usage-${session.id}.json`, usage ?? {})
  }, [usage, session.id])

  const empty = !view.max || view.max <= 0 || view.usedTokens == null
  if (empty) {
    return (
      <div className="side-page side-page-context">
        <SideCard title={t('contextPage.windowTitle')}>
          <p className="side-card-empty">{loading ? t('contextPage.loading') : t('contextPage.empty')}</p>
          {!live && !session.terminated && (
            <p className="side-card-empty ctx-page-hint">{t('contextPage.resumeHint')}</p>
          )}
        </SideCard>
      </div>
    )
  }

  const hasRows = view.buckets.length > 0 || view.unattributed !== null
  const mismatch = view.reconcile.kind === 'mismatch'
  const usedAside = view.usedTokens != null
    ? `${view.measured <= 0 ? '~' : ''}${formatTokens(view.usedTokens)}`
    : undefined

  return (
    <div className="side-page side-page-context">
      <ContextHeader
        view={view}
        usage={usage}
        live={live}
        loading={loading}
        timeMode={timeMode}
        onTimeMode={setTimeMode}
        onRefresh={retry}
        onRaw={openRaw}
        onExport={exportJson}
        focus={focus}
        onHover={onHover}
        onSelect={handleSelect}
        matches={matches}
      />

      <SideCard title={t('contextPage.usedTitle')} aside={usedAside}>
        {mismatch ? (
          <p className="ctx-page-warning" role="status">
            {t('contextPage.warning.mismatch', { pct: view.reconcile.overPct ?? 0 })}
          </p>
        ) : (
          <ContextMap
            view={view}
            focus={focus}
            matches={matches}
            onHover={onHover}
            onSelect={handleSelect}
          />
        )}
      </SideCard>

      {view.steps.length > 0 && (
        <ContextTemporal
          view={view}
          timeMode={timeMode}
          onTimeMode={setTimeMode}
          focus={focus}
          matches={matches}
          onHover={onHover}
          onSelect={handleSelect}
        />
      )}

      {hasRows ? (
        <ContextLedger
          view={view}
          focus={focus}
          selected={selected}
          onSelect={handleSelect}
          onHover={onHover}
          matches={matches}
          onInspect={inspectItem}
          onOpenRawAll={openRawAll}
        />
      ) : (
        <SideCard title={t('contextPage.breakdownTitle')}>
          <p className="side-card-empty">
            {loading
              ? t('contextPage.loading')
              : !live && !session.terminated
                ? t('contextPage.resumeHint')
                : t('contextPage.noBreakdown')}
          </p>
        </SideCard>
      )}

      {error && live && (
        <span className="hint ctx-page-hint">
          {hasRows ? t('contextPage.refreshFailed') : t('contextPage.loadFailed')}{' '}
          <button type="button" className="settings-reset-link" onClick={retry}>
            {t('contextPage.retry')}
          </button>
        </span>
      )}
      {!live && !session.terminated && hasRows && (
        <span className="hint ctx-page-hint">{t('contextPage.resumeHint')}</span>
      )}

      {rawState.open && (
        <Suspense fallback={null}>
          <ContextRawModal
            sessionId={session.id}
            initialTarget={rawState.target}
            onClose={() => setRawState({ open: false, target: null })}
          />
        </Suspense>
      )}
    </div>
  )
}
