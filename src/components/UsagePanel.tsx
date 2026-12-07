// Per-session usage content — the structured data behind the CLI's
// `/usage` command: session cost / duration / line totals, a per-model
// token+cost table, and (for claude.ai plan sessions) rate-limit window
// meters. Rendered inside the Session Settings "Usage" tab as a
// `.settings-section` whose head carries the refresh action.
//
// The backing SDK API is EXPERIMENTAL — every read is defensive
// (`typeof` checks, optional chaining) and unknown fields are ignored.

import { memo, useEffect } from 'react'
import { useCountUp } from '../hooks/useCountUp'
import { IconLoader } from './icons/ToolIcons'
import { HoverHint } from './HoverHint'
import { formatTokens, formatElapsed } from '../utils/format'
import { useT, type TFunction } from '../i18n/useT'
import {
  USAGE_WINDOW_KEYS,
  USAGE_WINDOW_LABEL_KEYS,
  type SessionUsageData,
  type UsageRateLimitWindow,
} from '../../shared/usage'
import { ACCOUNT_PROVIDER_LABEL_KEYS, type AccountInfoData } from '../../shared/account-info'
import { clamp } from '../utils/clamp'
import { LockedFeatureNotice } from './LockedFeatureNotice'

interface Props {
  sessionId: string
  data: SessionUsageData | null
  /** Authenticated-account info (fetched by the same refresh as `data`;
   *  null when unavailable — it's supplementary and never blocks usage). */
  account?: AccountInfoData | null
  /** Capability projection (SessionInfo.accountInfoSupported). Explicit
   *  false = the provider has no account/plan surface: the Account section
   *  shows the locked-feature notice instead of rows. Undefined (legacy
   *  frames) keeps the rows-when-present behavior. */
  accountInfoSupported?: boolean
  loading: boolean
  error: string | null
  onRefresh: () => void
  /** The server can serve `/usage` right now (session is running and not
   *  terminated). It's a live-Query-only control read, so when unavailable
   *  skip the auto-fetch and show a note instead of an error. Data loaded
   *  before the session went dormant/terminated stays visible. */
  available?: boolean
}

const SUBSCRIPTION_KEYS: Record<
  string,
  'panel.usage.plan.pro' | 'panel.usage.plan.max' | 'panel.usage.plan.team' | 'panel.usage.plan.enterprise' | undefined
> = {
  pro: 'panel.usage.plan.pro',
  max: 'panel.usage.plan.max',
  team: 'panel.usage.plan.team',
  enterprise: 'panel.usage.plan.enterprise',
}

function fmtCost(v: unknown): string | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? `$${v.toFixed(4)}`
    : null
}

function fmtNum(v: unknown): string | null {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : null
}

function levelFor(pct: number): 'ok' | 'warn' | 'danger' {
  return pct >= 90 ? 'danger' : pct >= 70 ? 'warn' : 'ok'
}

/** Tooltip for the per-model cache cell: the combined number stays in the
 *  table; the hover title breaks it into read vs write, and — when the SDK
 *  (0.3.311+) reports them — the 5m/1h cache-write TTL split. An ABSENT
 *  TTL sub-field is omitted, never shown as a hard zero: per the SDK docs
 *  absence means no turn recorded the field (or an older CLI ran part of
 *  the session), which is unknown rather than measured-zero. Null when the
 *  entry carries no cache fields at all (older CLIs): the cell renders '—'
 *  and gains no title. */
function cacheTooltip(
  read: number | null,
  write: number | null,
  m5: number | null,
  h1: number | null,
  t: TFunction<'settingsPanel'>,
): string | null {
  // Absent fields are omitted, never rendered as a hard zero — same rule
  // for read/write as for the TTL sub-fields below (the SDK docs define
  // absence as "no turn recorded the field", i.e. unknown). A present
  // zero is a real measurement and shows as '0'.
  const parts: string[] = []
  if (read != null) parts.push(t('panel.usage.cacheRead', { tokens: formatTokens(read) }))
  if (write != null) parts.push(t('panel.usage.cacheWrite', { tokens: formatTokens(write) }))
  if (parts.length === 0) return null
  const ttl = [
    m5 != null ? t('panel.usage.cache5m', { tokens: formatTokens(m5) }) : null,
    h1 != null ? t('panel.usage.cache1h', { tokens: formatTokens(h1) }) : null,
  ]
    .filter((p): p is string => p != null)
    .join(' + ')
  if (ttl) parts.push(ttl)
  return parts.join(' · ')
}

function WindowMeter({ label, window }: { label: string; window: UsageRateLimitWindow | null | undefined }) {
  const t = useT('settingsPanel')
  // A window can be present-but-null (unknown on the backend) — render a
  // muted "unknown" row rather than hiding it, so users know the window exists.
  const util =
    typeof window?.utilization === 'number' && Number.isFinite(window.utilization)
      ? clamp(Math.round(window.utilization), 0, 100)
      : null
  const resets =
    typeof window?.resets_at === 'string' && window.resets_at
      ? new Date(window.resets_at)
      : null
  const resetsText =
    resets && !Number.isNaN(resets.getTime()) ? resets.toLocaleString() : null
  const level = util != null ? levelFor(util) : 'ok'
  return (
    <div className="usage-window">
      <div className="usage-window-head">
        <span className="usage-window-label">{label}</span>
        <span className={`usage-window-pct usage-window-pct-${level}`}>
          {util != null ? `${util}%` : t('panel.usage.unknown')}
        </span>
      </div>
      <div className="usage-meter-track" aria-hidden>
        <div className={`usage-meter-fill usage-meter-fill-${level}`} style={{ transform: `scaleX(${Math.min(Math.max(util ?? 0, 0), 100) / 100})` }} />
      </div>
      {resetsText && (
        <div className="usage-window-resets">
          {t('panel.usage.resets', { time: resetsText })}
        </div>
      )}
    </div>
  )
}

export const UsagePanel = memo(function UsagePanel({
  sessionId,
  data,
  account,
  accountInfoSupported,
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

  const totals = data?.session
  // A provider that reports tokens but no pricing (the native provider) sets
  // cost_available:false. Show an explicit dash instead of a misleading $0.
  const costAvailable = data?.cost_available !== false
  // Animate the session-total cost readout toward its latest value (glide,
  // not jump) when the number is present and meaningful.
  const costNum =
    costAvailable && typeof totals?.total_cost_usd === 'number' && Number.isFinite(totals.total_cost_usd)
      ? totals.total_cost_usd
      : null
  const animatedCostNum = useCountUp(costNum ?? 0, 500)
  const animatedCost = !costAvailable
    ? '—'
    : costNum !== null && costNum > 0
      ? `$${animatedCostNum.toFixed(4)}`
      : '$0.0000'
  const apiDur = typeof totals?.total_api_duration_ms === 'number' ? formatElapsed(totals.total_api_duration_ms) : null
  const wallDur = typeof totals?.total_duration_ms === 'number' ? formatElapsed(totals.total_duration_ms) : null
  const added = fmtNum(totals?.total_lines_added)
  const removed = fmtNum(totals?.total_lines_removed)
  const subKey = data?.subscription_type ? SUBSCRIPTION_KEYS[data.subscription_type] : undefined
  const subLabel = subKey ? t(subKey) : data?.subscription_type ?? null
  const rateLimits = data?.rate_limits
  const modelEntries = Object.entries(totals?.model_usage ?? {}) as [string, Record<string, unknown>][]
  const extra = rateLimits?.extra_usage

  // Account rows — every value is already narrowed server-side, so anything
  // present is displayable. Rows render only when their value exists; a
  // third-party / gateway session typically shows just the backend row.
  const accountSubKey = account?.subscriptionType
    ? SUBSCRIPTION_KEYS[account.subscriptionType]
    : undefined
  const accountSub = accountSubKey ? t(accountSubKey) : account?.subscriptionType ?? null
  const accountRows: { label: string; value: string; title?: string }[] = []
  if (account?.email) accountRows.push({ label: t('panel.usage.account.email'), value: account.email })
  if (account?.organization) {
    accountRows.push({ label: t('panel.usage.account.org'), value: account.organization })
  }
  if (accountSub) accountRows.push({ label: t('panel.usage.account.plan'), value: accountSub })
  if (account?.apiProvider) {
    const authBits = [account.tokenSource, account.apiKeySource].filter(Boolean).join(' · ')
    accountRows.push({
      label: t('panel.usage.account.auth'),
      value: t(ACCOUNT_PROVIDER_LABEL_KEYS[account.apiProvider]),
      title: authBits || undefined,
    })
  } else if (account?.tokenSource || account?.apiKeySource) {
    // No known provider enum, but a source is reported — still useful.
    accountRows.push({
      label: t('panel.usage.account.auth'),
      value: [account.tokenSource, account.apiKeySource].filter(Boolean).join(' · '),
    })
  }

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

          {/* A provider without an account surface shows the honest lock
              note — never an empty section, never rows it can't serve. */}
          {accountInfoSupported === false ? (
            <section className="usage-section usage-account">
              <h3 className="usage-section-title">{t('panel.usage.account')}</h3>
              <LockedFeatureNotice />
            </section>
          ) : accountRows.length > 0 && (
            <section className="usage-section usage-account">
              <h3 className="usage-section-title">{t('panel.usage.account')}</h3>
              <div className="usage-account-rows">
                {accountRows.map((row) => (
                  <HoverHint
                    key={row.label}
                    label={row.title ?? row.value}
                    side="top"
                    disabled={!(row.title ?? row.value)}
                  >
                    <div className="usage-account-row">
                      <span className="usage-account-label">{row.label}</span>
                      <span className="usage-account-value">{row.value}</span>
                    </div>
                  </HoverHint>
                ))}
              </div>
            </section>
          )}

          {data && (
            <>
              <section className="usage-section">
                <div className="usage-cost-row">
                  <HoverHint label={t('panel.usage.costUnavailable')} side="top" disabled={costAvailable}>
                  <span className="usage-cost">{animatedCost}</span>
                </HoverHint>
                  <span className="usage-cost-caption">{t('panel.usage.sessionTotal')}</span>
                </div>
                <div className="usage-totals">
                  {wallDur && (
                    <HoverHint label={t('panel.usage.wallDuration')} side="top">
                      <span>{t('panel.usage.total', { duration: wallDur })}</span>
                    </HoverHint>
                  )}
                  {apiDur && (
                    <HoverHint label={t('panel.usage.apiDurationHint')} side="top">
                      <span>{t('panel.usage.api', { duration: apiDur })}</span>
                    </HoverHint>
                  )}
                  {added != null && removed != null && (
                    <HoverHint label={t('panel.usage.linesHint')} side="top">
                      <span>{t('panel.usage.lines', { added, removed })}</span>
                    </HoverHint>
                  )}
                </div>
              </section>

              {modelEntries.length > 0 && (
                <section className="usage-section">
                  <h3 className="usage-section-title">{t('panel.usage.byModel')}</h3>
                  <table className="usage-model-table">
                    <thead>
                      <tr>
                        <th>{t('panel.usage.col.model')}</th>
                        <th>{t('panel.usage.col.in')}</th>
                        <th>{t('panel.usage.col.out')}</th>
                        <HoverHint label={t('panel.usage.thinkHint')} side="top">
                          <th>{t('panel.usage.col.think')}</th>
                        </HoverHint>
                        <th>{t('panel.usage.col.cache')}</th>
                        <th>{t('panel.usage.col.cost')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {modelEntries.map(([model, m]) => {
                        const get = (k: string): number | null =>
                          typeof m[k] === 'number' && Number.isFinite(m[k] as number)
                            ? (m[k] as number)
                            : null
                        const inTok = get('inputTokens')
                        const outTok = get('outputTokens')
                        const thinkTok = get('thinkingTokens')
                        const cacheRead = get('cacheReadInputTokens')
                        const cacheWrite = get('cacheCreationInputTokens')
                        const cache5m = get('cacheCreationEphemeral5mInputTokens')
                        const cache1h = get('cacheCreationEphemeral1hInputTokens')
                        const cacheTok = (cacheRead ?? 0) + (cacheWrite ?? 0)
                        const cacheTitle = cacheTooltip(cacheRead, cacheWrite, cache5m, cache1h, t)
                        const mCost = fmtCost(m.costUSD)
                        return (
                          <tr key={model}>
                            <HoverHint label={model} side="top">
                              <td className="usage-model-name">
                                {model}
                              </td>
                            </HoverHint>
                            <td>{inTok != null ? formatTokens(inTok) : '—'}</td>
                            <td>{outTok != null ? formatTokens(outTok) : '—'}</td>
                            <td>{thinkTok != null ? formatTokens(thinkTok) : '—'}</td>
                            <HoverHint label={cacheTitle} side="top" disabled={!(cacheTok > 0 && cacheTitle)}>
                              <td>
                                {cacheTok > 0 ? formatTokens(cacheTok) : '—'}
                              </td>
                            </HoverHint>
                            <td>{mCost ?? '—'}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </section>
              )}

              <section className="usage-section">
                <h3 className="usage-section-title">{t('panel.usage.planLimits')}</h3>
                {data.rate_limits_available ? (
                  <>
                    {USAGE_WINDOW_KEYS.map((key) => (
                      <WindowMeter key={key} label={t(USAGE_WINDOW_LABEL_KEYS[key])} window={rateLimits?.[key]} />
                    ))}
                    {extra && (extra.is_enabled ?? true) && (
                      <div className="usage-extra">
                        {t('panel.usage.extraUsage', {
                          used: fmtNum(extra.used_credits) ?? '—',
                          limit: fmtNum(extra.monthly_limit) ?? '—',
                          currency: extra.currency ?? '',
                        })}
                        {typeof extra.utilization === 'number' && (
                          <>
                            {' '}
                            {t('panel.usage.extraPct', { pct: Math.round(extra.utilization) })}
                          </>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="usage-muted">{t('panel.usage.planUnavailable')}</p>
                )}
              </section>
            </>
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
          {subLabel && <span className="usage-sub-badge">{subLabel}</span>}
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
