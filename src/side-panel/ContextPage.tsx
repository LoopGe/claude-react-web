// Side-panel Context page: an opencode-style context-usage tab.
//
// Dock-rendered (like OverviewPage / FilesPage), not a Chat-owned slot: every
// number comes from the session store's WS-pushed `contextUsage` snapshot plus
// the on-demand detailed REST fetch, so no Chat state needs to be lifted.
// Mount == shown, so the detailed fetch fires when the tab opens (the hook
// carries a short per-session TTL cache and a manual refresh that bypasses it).
//
// The breakdown groups rows into "Session" (conversation messages) and "Config &
// rules" (system prompt, tool catalog, MCP, skills, memory). Row percentages are
// share of the USED context; the ring and segmented bar report share of the
// full window, matching the composer ContextBar / ContextOrb math.

import { useMemo, useState } from 'react'
import type { SessionInfo } from '../types'
import type { ContextUsage } from '../types/context-usage'
import { useSessionField } from '../session-store/selectors'
import { useDetailedContextUsage } from '../hooks/useDetailedContextUsage'
import { useT, type TFunction } from '../i18n/useT'
import { formatJson, formatTokens } from '../utils/format'
import {
  buildContextBreakdown,
  formatContextShare,
  type ContextBreakdownRow,
  type ContextBreakdownGroup,
  type ContextCategoryId,
  type ContextGroupId,
} from '../utils/context-breakdown'
import {
  IconBrain,
  IconChevronDown,
  IconChevronRight,
  IconClipboardList,
  IconCommand,
  IconFileText,
  IconGlobe,
  IconLayers,
  IconMessageCircle,
  IconNotebook,
  IconRefresh,
  IconSettings,
  IconSparkles,
} from '../components/icons/ToolIcons'
import { SideCard } from './SideCard'

function CategoryIcon({ id }: { id: ContextCategoryId }) {
  switch (id) {
    case 'messages':
      return <IconMessageCircle size={14} />
    case 'checkpoint':
      return <IconClipboardList size={14} />
    case 'system':
      return <IconSettings size={14} />
    case 'tools':
      return <IconCommand size={14} />
    case 'mcpTools':
      return <IconGlobe size={14} />
    case 'mcpInstructions':
      return <IconNotebook size={14} />
    case 'skills':
      return <IconSparkles size={14} />
    case 'memoryFiles':
      return <IconFileText size={14} />
    case 'memory':
      return <IconBrain size={14} />
    default:
      return <IconLayers size={14} />
  }
}

function categoryLabel(t: TFunction<'chat'>, row: ContextBreakdownRow): string {
  switch (row.id) {
    case 'messages':
      return t('contextPage.category.messages')
    case 'checkpoint':
      return t('contextPage.category.checkpoint')
    case 'system':
      return t('contextPage.category.system')
    case 'tools':
      return t('contextPage.category.tools')
    case 'mcpTools':
      return t('contextPage.category.mcpTools')
    case 'mcpInstructions':
      return t('contextPage.category.mcpInstructions')
    case 'skills':
      return t('contextPage.category.skills')
    case 'memoryFiles':
      return t('contextPage.category.memoryFiles')
    case 'memory':
      return t('contextPage.category.memory')
    default:
      return row.name
  }
}

function groupLabel(t: TFunction<'chat'>, id: ContextGroupId): string {
  return id === 'session' ? t('contextPage.group.session') : t('contextPage.group.config')
}

function BreakdownRowView({
  row,
  t,
  expanded,
  onToggle,
}: {
  row: ContextBreakdownRow
  t: TFunction<'chat'>
  expanded: boolean
  onToggle: () => void
}) {
  const label = categoryLabel(t, row)
  const shareText = formatContextShare(row.share)
  const barPct = row.share == null ? 0 : Math.max(0, Math.min(100, row.share * 100))
  const hasChildren = row.children.length > 0
  return (
    <li className="ctx-page-row-item">
      <div className="ctx-page-row">
        <span className="ctx-page-row-icon" data-ctx-tone={row.tone} aria-hidden>
          <CategoryIcon id={row.id} />
        </span>
        <span className="ctx-page-row-label" title={row.name}>
          {label}
        </span>
        {hasChildren && (
          <button
            type="button"
            className="ctx-page-row-toggle"
            aria-expanded={expanded}
            aria-label={t(expanded ? 'contextPage.collapse' : 'contextPage.expand', { name: label })}
            onClick={onToggle}
          >
            {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </button>
        )}
        <span className="ctx-page-row-bar" aria-hidden>
          <span data-ctx-tone={row.tone} style={{ width: `${barPct}%` }} />
        </span>
        <span className="ctx-page-row-tokens">{formatTokens(row.tokens)}</span>
        <span
          className="ctx-page-row-share"
          title={row.share != null ? t('contextPage.shareHint', { percent: shareText }) : undefined}
        >
          {shareText}
        </span>
      </div>
      {hasChildren && expanded && (
        <ul className="ctx-page-children">
          {row.children.map((child) => (
            <li key={child.key} className="ctx-page-child">
              <span className="ctx-page-child-name" title={child.name}>
                {child.name}
              </span>
              {child.hint && <span className="ctx-page-child-hint">{child.hint}</span>}
              <span className="ctx-page-child-tokens">{formatTokens(child.tokens)}</span>
              <span className="ctx-page-child-share">{formatContextShare(child.share)}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

function BreakdownGroupView({
  group,
  t,
  expanded,
  onToggle,
}: {
  group: ContextBreakdownGroup
  t: TFunction<'chat'>
  expanded: ReadonlySet<string>
  onToggle: (key: string) => void
}) {
  if (group.rows.length === 0) return null
  return (
    <div className="ctx-page-group">
      <div className="ctx-page-group-head">
        <span>{groupLabel(t, group.id)}</span>
        <span className="ctx-page-group-tokens">{formatTokens(group.tokens)}</span>
      </div>
      <ul className="ctx-page-rows">
        {group.rows.map((row) => (
          <BreakdownRowView
            key={row.key}
            row={row}
            t={t}
            expanded={expanded.has(row.key)}
            onToggle={() => onToggle(row.key)}
          />
        ))}
      </ul>
    </div>
  )
}

export function ContextPage({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const live = session.running === true
  const lite = useSessionField(session.id, 'contextUsage')
  const { detailed, loading, error, retry } = useDetailedContextUsage(session.id, live)
  // Live lite fields win over the detailed fetch; categories ride in from the
  // detailed payload (same merge order as SettingsPanel / ContextOrb).
  const usage = useMemo<ContextUsage | null>(
    () => (detailed || lite ? { ...detailed, ...lite } : null),
    [detailed, lite],
  )
  const breakdown = useMemo(() => buildContextBreakdown(usage), [usage])
  const [raw, setRaw] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())

  const toggleRow = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const max = breakdown.window
  const usedTokens = breakdown.usedTokens
  const ifEmpty = !max || max <= 0 || usedTokens == null

  if (ifEmpty) {
    return (
      <div className="side-page side-page-context">
        <SideCard title={t('contextPage.windowTitle')}>
          <p className="side-card-empty">
            {loading ? t('contextPage.loading') : t('contextPage.empty')}
          </p>
          {!live && !session.terminated && (
            <p className="side-card-empty ctx-page-hint">{t('contextPage.resumeHint')}</p>
          )}
        </SideCard>
      </div>
    )
  }

  const pct = Math.round(breakdown.usedPct ?? 0)
  const levelClass =
    breakdown.level === 'danger' ? ' danger' : breakdown.level === 'warn' ? ' warn' : ''
  const autoCompactOff = usage?.autoCompactEnabled === false
  const barTotal = Math.max(max, usedTokens, 1)
  const segments = breakdown.usedRows.length > 0
    ? breakdown.usedRows.map((row) => ({
        key: row.key,
        tone: row.tone as string,
        width: (row.tokens / barTotal) * 100,
        title: `${categoryLabel(t, row)}: ${formatTokens(row.tokens)}`,
      }))
    : usedTokens > 0
      ? [{ key: 'used', tone: 'used', width: (usedTokens / barTotal) * 100, title: formatTokens(usedTokens) }]
      : []
  if (breakdown.bufferTokens > 0) {
    segments.push({
      key: 'buffer',
      tone: 'buffer',
      width: (breakdown.bufferTokens / barTotal) * 100,
      title: t('contextPage.buffer', { tokens: formatTokens(breakdown.bufferTokens) }),
    })
  }
  if (breakdown.freeTokens > 0) {
    segments.push({
      key: 'free',
      tone: 'free',
      width: (breakdown.freeTokens / barTotal) * 100,
      title: t('contextPage.free', { tokens: formatTokens(breakdown.freeTokens) }),
    })
  }
  const thresholdPct = breakdown.thresholdPct != null
    ? Math.max(0, Math.min(100, breakdown.thresholdPct))
    : null
  const hasRows = breakdown.groups.some((group) => group.rows.length > 0)
  const autoCompactText =
    autoCompactOff
      ? t('contextPage.autoCompactOff')
      : breakdown.threshold != null && breakdown.threshold > 0
        ? t('contextPage.autoCompact', { tokens: formatTokens(breakdown.threshold) })
        : null
  const headroomParts: string[] = []
  if (breakdown.bufferTokens > 0) {
    headroomParts.push(t('contextPage.buffer', { tokens: formatTokens(breakdown.bufferTokens) }))
  }
  if (breakdown.freeTokens > 0) {
    headroomParts.push(t('contextPage.free', { tokens: formatTokens(breakdown.freeTokens) }))
  }

  return (
    <div className="side-page side-page-context">
      <SideCard
        title={t('contextPage.windowTitle')}
        aside={usage?.model ?? undefined}
        action={
          <>
            <button
              type="button"
              className={`ctx-page-text-btn${raw ? ' on' : ''}`}
              aria-pressed={raw}
              onClick={() => setRaw((value) => !value)}
            >
              {t('contextPage.raw')}
            </button>
            <button
              type="button"
              className="ctx-page-icon-btn"
              disabled={!live || loading}
              aria-label={t('contextPage.refresh')}
              title={t('contextPage.refresh')}
              onClick={retry}
            >
              <IconRefresh size={14} />
            </button>
          </>
        }
      >
        <div
          className="ctx-page-summary-main"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label={t('contextPage.usedAria', {
            percent: pct,
            used: formatTokens(usedTokens),
            max: formatTokens(max),
          })}
        >
          <span className={`ctx-page-ring${levelClass}`} aria-hidden>
            <svg viewBox="0 0 36 36">
              <circle className="ctx-page-ring-track" cx="18" cy="18" r="15" />
              <circle
                className="ctx-page-ring-fill"
                cx="18"
                cy="18"
                r="15"
                pathLength={100}
                style={{ strokeDashoffset: 100 - Math.max(0, Math.min(100, breakdown.usedPct ?? 0)) }}
              />
            </svg>
          </span>
          <span className="ctx-page-summary-numbers">
            <span className="ctx-page-pct">{pct}%</span>
            <span className="ctx-page-sep" aria-hidden>
              ·
            </span>
            <span className="ctx-page-used">
              {formatTokens(usedTokens)} / {formatTokens(max)}
            </span>
          </span>
        </div>
        <div className="ctx-page-bar" role="img" aria-label={t('contextPage.barAria')}>
          {segments.map((segment) => (
            <span
              key={segment.key}
              className="ctx-page-seg"
              data-ctx-tone={segment.tone}
              title={segment.title}
              style={{ width: `${Math.max(0, Math.min(100, segment.width))}%` }}
            />
          ))}
          {thresholdPct != null && (
            <span
              className={`ctx-page-threshold${autoCompactOff ? ' off' : ''}`}
              style={{ left: `${thresholdPct}%` }}
              aria-hidden
            />
          )}
        </div>
        {(autoCompactText || headroomParts.length > 0) && (
          <div className="ctx-page-summary-foot">
            {autoCompactText && <span>{autoCompactText}</span>}
            {headroomParts.length > 0 && <span>{headroomParts.join(' · ')}</span>}
          </div>
        )}
      </SideCard>

      <SideCard title={t('contextPage.usedTitle')} aside={formatTokens(usedTokens)}>
        {hasRows ? (
          breakdown.groups.map((group) => (
            <BreakdownGroupView
              key={group.id}
              group={group}
              t={t}
              expanded={expanded}
              onToggle={toggleRow}
            />
          ))
        ) : loading ? (
          <p className="side-card-empty">{t('contextPage.loading')}</p>
        ) : (
          <p className="side-card-empty">
            {!live && !session.terminated ? t('contextPage.resumeHint') : t('contextPage.noBreakdown')}
          </p>
        )}
        {breakdown.deferredRows.length > 0 && (
          <div className="ctx-page-deferred">
            {breakdown.deferredRows.map((row) => (
              <div key={row.key} className="ctx-page-deferred-row">
                <span className="ctx-page-row-label" title={row.name}>
                  {categoryLabel(t, row)}
                </span>
                <span className="ctx-page-deferred-tag">{t('contextPage.notInjected')}</span>
                <span className="ctx-page-row-tokens">{formatTokens(row.tokens)}</span>
              </div>
            ))}
          </div>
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
      </SideCard>

      {raw && (
        <SideCard title={t('contextPage.rawTitle')}>
          <pre className="tool-input settings-raw-pre ctx-page-raw">{formatJson(usage ?? {})}</pre>
        </SideCard>
      )}
    </div>
  )
}
