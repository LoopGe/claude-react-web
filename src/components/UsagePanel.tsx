// Per-session usage content — the native provider's MAIN-conversation
// per-model token totals plus the server's auxiliary-call aggregate (recap,
// prompt suggestions, titles, hooks, dreams, compact summaries, …). Rendered
// inside the Session Settings "Usage" tab as a `.settings-section` whose head
// carries the refresh action.
//
// Tokens only: the native provider has no pricing table, so there is no cost
// column and no dollar readout. Auxiliary calls are a separate bucket (the
// prompt-suggestion fork replays the main prefix; counting it here would
// double-count the conversation).

import { memo, useEffect } from 'react'
import { IconLoader } from './icons/ToolIcons'
import { HoverHint } from './HoverHint'
import { formatTokens } from '../utils/format'
import { useT, type TFunction } from '../i18n/useT'
import {
  USAGE_AUX_CALLER_KEYS,
  type SessionUsageData,
  type UsageAuxCaller,
  type UsageAuxEntry,
  type UsageModelEntry,
} from '../../shared/usage'

interface Props {
  sessionId: string
  data: SessionUsageData | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  /** The server can serve `/usage` right now (session is running and not
   *  terminated). It's a live-Query-only control read, so when unavailable
   *  skip the auto-fetch and show a note instead of an error. Data loaded
   *  before the session went dormant/terminated stays visible. */
  available?: boolean
}

/** Display labels for the auxiliary callers, in the fixed table order. */
const AUX_LABEL_KEYS = {
  recap: 'panel.usage.aux.recap',
  promptSuggestion: 'panel.usage.aux.promptSuggestion',
  sessionTitle: 'panel.usage.aux.sessionTitle',
  memoryRecall: 'panel.usage.aux.memoryRecall',
  webFetch: 'panel.usage.aux.webFetch',
  promptHook: 'panel.usage.aux.promptHook',
  agentHook: 'panel.usage.aux.agentHook',
  dream: 'panel.usage.aux.dream',
  compactSummary: 'panel.usage.aux.compactSummary',
  commitMessage: 'panel.usage.aux.commitMessage',
  autoClassifier: 'panel.usage.aux.autoClassifier',
  pluginAi: 'panel.usage.aux.pluginAi',
} as const satisfies Record<UsageAuxCaller, string>

function fmtCell(v: number | undefined | null): string {
  return typeof v === 'number' && Number.isFinite(v) ? formatTokens(v) : '—'
}

function numOrNull(v: number | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** Tooltip for a cache cell: the combined read+write number stays in the
 *  table; the hover card breaks it into read vs write. Absent fields are
 *  omitted, never rendered as a hard zero. Null when neither side is known. */
function cacheTooltip(
  read: number | null,
  write: number | null,
  t: TFunction<'settingsPanel'>,
): string | null {
  const parts: string[] = []
  if (read != null) parts.push(t('panel.usage.cacheRead', { tokens: formatTokens(read) }))
  if (write != null) parts.push(t('panel.usage.cacheWrite', { tokens: formatTokens(write) }))
  return parts.length > 0 ? parts.join(' · ') : null
}

interface CacheTotals {
  read: number
  write: number
  total: number
}

function sumCache(entries: readonly UsageModelEntry[]): CacheTotals {
  let read = 0
  let write = 0
  for (const entry of entries) {
    read += numOrNull(entry.cacheReadInputTokens) ?? 0
    write += numOrNull(entry.cacheCreationInputTokens) ?? 0
  }
  return { read, write, total: read + write }
}

function auxCache(entry: UsageAuxEntry): CacheTotals | null {
  const read = numOrNull(entry.cacheReadInputTokens)
  const write = numOrNull(entry.cacheCreationInputTokens)
  if (read == null && write == null) return null
  return { read: read ?? 0, write: write ?? 0, total: (read ?? 0) + (write ?? 0) }
}

export const UsagePanel = memo(function UsagePanel({
  sessionId,
  data,
  loading,
  error,
  onRefresh,
  available,
}: Props) {
  const t = useT('settingsPanel')
  // Refetch whenever the panel mounts with a session id (the panel is
  // unmounted when closed, so open == mount == fresh data). Sessions that
  // aren't running (dormant / terminated) can't serve /usage (a live-Query
  // control read), so skip the auto-fetch and let the muted note explain.
  useEffect(() => {
    if (sessionId && available) onRefresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onRefresh is stable per sessionId; re-running on identity changes would double-fetch.
  }, [sessionId, available])

  const modelEntries = Object.entries(data?.session?.model_usage ?? {})
  const auxEntries = USAGE_AUX_CALLER_KEYS
    .map((caller) => [caller, data?.auxiliary?.[caller]] as const)
    .filter((pair): pair is readonly [UsageAuxCaller, UsageAuxEntry] => {
      const entry = pair[1]
      return entry != null && entry.calls > 0
    })
  const mainCache = sumCache(modelEntries.map(([, entry]) => entry))
  const auxTotals = auxEntries.reduce(
    (acc, [, entry]) => ({
      calls: acc.calls + entry.calls,
      input: acc.input + (entry.inputTokens ?? 0),
      output: acc.output + (entry.outputTokens ?? 0),
      cacheRead: acc.cacheRead + (entry.cacheReadInputTokens ?? 0),
      cacheWrite: acc.cacheWrite + (entry.cacheCreationInputTokens ?? 0),
    }),
    { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  )
  const mainCacheTitle = mainCache.total > 0
    ? cacheTooltip(
        modelEntries.some(([, entry]) => entry.cacheReadInputTokens != null) ? mainCache.read : null,
        modelEntries.some(([, entry]) => entry.cacheCreationInputTokens != null) ? mainCache.write : null,
        t,
      )
    : null
  const auxCacheTitle = auxTotals.cacheRead + auxTotals.cacheWrite > 0
    ? cacheTooltip(
        auxEntries.some(([, entry]) => entry.cacheReadInputTokens != null) ? auxTotals.cacheRead : null,
        auxEntries.some(([, entry]) => entry.cacheCreationInputTokens != null) ? auxTotals.cacheWrite : null,
        t,
      )
    : null

  const content = (
    <>
      {!available && !data ? (
        <p className="usage-muted">{t('panel.usage.onlyLive')}</p>
      ) : (
        <>
          {/* Only offer a retry when /usage can actually be served — a
              stale error left over from a live-session refresh shouldn't
              surface once the session has gone dormant/terminated. */}
          {error && available && (
            <div className="usage-error">
              <p>{error}</p>
              <button className="usage-action" onClick={onRefresh}>
                {t('panel.usage.tryAgain')}
              </button>
            </div>
          )}

          {!error && !data && (
            <div className="usage-empty">
              <p>{loading ? t('panel.usage.loading') : t('panel.usage.none')}</p>
            </div>
          )}

          {data && modelEntries.length === 0 && auxEntries.length === 0 && (
            <div className="usage-empty">
              <p>{t('panel.usage.none')}</p>
            </div>
          )}

          {modelEntries.length > 0 && (
            <section className="usage-section">
              <h3 className="usage-section-title">{t('panel.usage.byModel')}</h3>
              <table className="usage-model-table">
                <thead>
                  <tr>
                    <th>{t('panel.usage.col.model')}</th>
                    <th>{t('panel.usage.col.in')}</th>
                    <th>{t('panel.usage.col.out')}</th>
                    <th>{t('panel.usage.col.cache')}</th>
                  </tr>
                </thead>
                <tbody>
                  {modelEntries.map(([model, m]) => {
                    const cache = sumCache([m])
                    const cacheTitle = cache.total > 0
                      ? cacheTooltip(numOrNull(m.cacheReadInputTokens), numOrNull(m.cacheCreationInputTokens), t)
                      : null
                    return (
                      <tr key={model}>
                        <HoverHint label={model} side="top">
                          <td className="usage-model-name">{model}</td>
                        </HoverHint>
                        <td>{fmtCell(m.inputTokens)}</td>
                        <td>{fmtCell(m.outputTokens)}</td>
                        <HoverHint label={cacheTitle ?? ''} side="top" disabled={!(cache.total > 0 && cacheTitle)}>
                          <td>{cache.total > 0 ? formatTokens(cache.total) : '—'}</td>
                        </HoverHint>
                      </tr>
                    )
                  })}
                </tbody>
                {modelEntries.length > 0 && (
                  <tfoot>
                    <tr className="usage-total-row">
                      <td className="usage-model-name">{t('panel.usage.totalRow')}</td>
                      <td>{fmtCell(modelEntries.reduce((n, [, m]) => n + (m.inputTokens ?? 0), 0))}</td>
                      <td>{fmtCell(modelEntries.reduce((n, [, m]) => n + (m.outputTokens ?? 0), 0))}</td>
                      <HoverHint label={mainCacheTitle ?? ''} side="top" disabled={!mainCacheTitle}>
                        <td>{mainCache.total > 0 ? formatTokens(mainCache.total) : '—'}</td>
                      </HoverHint>
                    </tr>
                  </tfoot>
                )}
              </table>
            </section>
          )}

          {auxEntries.length > 0 && (
            <section className="usage-section">
              <h3 className="usage-section-title">{t('panel.usage.aux.title')}</h3>
              <table className="usage-model-table usage-aux-table">
                <thead>
                  <tr>
                    <th>{t('panel.usage.aux.col.feature')}</th>
                    <th>{t('panel.usage.aux.col.calls')}</th>
                    <th>{t('panel.usage.col.in')}</th>
                    <th>{t('panel.usage.col.out')}</th>
                    <th>{t('panel.usage.col.cache')}</th>
                  </tr>
                </thead>
                <tbody>
                  {auxEntries.map(([caller, entry]) => {
                    const cache = auxCache(entry)
                    const cacheTitle = cache
                      ? cacheTooltip(
                          entry.cacheReadInputTokens != null ? cache.read : null,
                          entry.cacheCreationInputTokens != null ? cache.write : null,
                          t,
                        )
                      : null
                    const models = entry.models?.join(' · ') ?? ''
                    return (
                      <tr key={caller}>
                        <HoverHint label={models} side="top" disabled={!models}>
                          <td className="usage-model-name">{t(AUX_LABEL_KEYS[caller])}</td>
                        </HoverHint>
                        <td>{entry.calls}</td>
                        <td>{fmtCell(entry.inputTokens)}</td>
                        <td>{fmtCell(entry.outputTokens)}</td>
                        <HoverHint
                          label={cacheTitle ?? ''}
                          side="top"
                          disabled={!((cache?.total ?? 0) > 0 && cacheTitle)}
                        >
                          <td>{cache && cache.total > 0 ? formatTokens(cache.total) : '—'}</td>
                        </HoverHint>
                      </tr>
                    )
                  })}
                </tbody>
                {auxEntries.length > 0 && (
                  <tfoot>
                    <tr className="usage-total-row">
                      <td className="usage-model-name">{t('panel.usage.totalRow')}</td>
                      <td>{auxTotals.calls}</td>
                      <td>{fmtCell(auxTotals.input)}</td>
                      <td>{fmtCell(auxTotals.output)}</td>
                      <HoverHint label={auxCacheTitle ?? ''} side="top" disabled={!auxCacheTitle}>
                        <td>
                          {auxTotals.cacheRead + auxTotals.cacheWrite > 0
                            ? formatTokens(auxTotals.cacheRead + auxTotals.cacheWrite)
                            : '—'}
                        </td>
                      </HoverHint>
                    </tr>
                  </tfoot>
                )}
              </table>
              <p className="usage-muted usage-aux-hint">{t('panel.usage.aux.hint')}</p>
            </section>
          )}
        </>
      )}
    </>
  )

  return (
    <div className="settings-stack">
      <div className="settings-tab-head">
        <span className="settings-section-head-title">
          <h4>{t('panel.usage.title')}</h4>
        </span>
        <span className="settings-section-head-actions">
          <button
            className="btn btn-sm"
            onClick={onRefresh}
            disabled={loading || !available}
            aria-label={t('panel.usage.refreshAria')}
          >
            {loading ? <IconLoader size={12} className="settings-card-spin" /> : t('panel.usage.refresh')}
          </button>
        </span>
      </div>
      <div className="usage-body">{content}</div>
    </div>
  )
})