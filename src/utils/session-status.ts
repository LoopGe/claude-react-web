import type { SessionInfo } from '../types'
import type { TFunction } from '../i18n/useT'

/** Pure predicate for the sidebar's "waiting" state — a running session whose
 *  parent turn has COMPLETED but which still has background (async) subagents
 *  in flight. Mirrors the per-card dot (SessionCard) exactly, so the
 *  collapsed-group badge and the card can never disagree; statusClass and
 *  statusLabel reuse it for the same signal. */
export function isWaiting(s: SessionInfo): boolean {
  return s.running && !s.working && (s.backgroundSubagentCount ?? 0) > 0
}

/** Whether the session reads as actively busy: a turn in flight/queued
 *  (`working`) or a host-driven compaction holding the live `compacting` flag.
 *  Compaction runs outside a turn on the idle paths (manual `/compact`,
 *  post-settle / pre-send auto-compact) so `working` stays false; folding
 *  `compacting` in here keeps the working marker on every status surface
 *  while the summary runs. */
function isBusy(s: SessionInfo): boolean {
  return s.working || s.compacting === true
}

/** Distill a session's liveness/health into a single CSS class used by
 *  the header status dot. Kept separate from the label so colours and
 *  wording can evolve independently. */
export type SessionStatusClass = 'terminated' | 'dormant' | 'working' | 'waiting' | 'err' | 'live'

export function statusClass(s: SessionInfo): SessionStatusClass {
  if (s.terminated) return 'terminated'
  // A dormant session (!running && !terminated) stays 'dormant' even when it
  // carries a stale error (e.g. a spawn_failed whose workspace is now fixed) —
  // it's resumable, not dead. 'err' is reserved for a RUNNING session that
  // has nonetheless errored.
  if (!s.running) return 'dormant'
  // Precedence deliberately matches the sidebar chip (SessionCard): an
  // actively-working turn beats a background subagent beats a stale error.
  // A running session with background work in flight is "waiting" even if it
  // also carries an error — the amber is more informative than the red here,
  // and the error text still surfaces in the card body / title tooltip.
  if (isBusy(s)) return 'working'
  if (isWaiting(s)) return 'waiting'
  if (s.error) return 'err'
  return 'live'
}

export function statusLabel(s: SessionInfo, t: TFunction<'status'>): string {
  if (s.terminated) {
    const reason = s.terminatedReason
    if (reason === 'query_error') return t('session.ended.upstreamError')
    if (reason === 'query_ended') return t('session.ended.connectionClosed')
    if (reason === 'process_killed') return t('session.ended.processKilled')
    if (reason === 'process_exited') return t('session.ended.processExited')
    if (reason === 'spawn_failed') return t('session.ended.cliFailed')
    if (reason === 'init_stuck') return t('session.ended.initTimeout')
    if (reason === 'stuck') return t('session.ended.unresponsive')
    if (reason === 'deleted') return t('session.deleted')
    if (reason === 'transcript_missing') return t('session.ended.transcriptMissing')
    if (reason === 'no_data') return t('session.ended.noData')
    if (reason === 'crash_recovered_fork') return t('session.ended.recoveredFork')
    return t('session.ended.generic')
  }
  // Dormant + stale error (e.g. spawn_failed): resumable, not dead — frame
  // it as a failed resume attempt so the user knows to retry after fixing
  // the underlying cause (missing CLI binary, etc.).
  if (!s.running && s.error) return t('session.resumeFailed', { error: s.error })
  if (s.working) return t('session.working')
  if (s.compacting === true) return t('session.compacting')
  if (isWaiting(s)) {
    const n = s.backgroundSubagentCount!
    return t.plural('session.waitingSubagent', n, { count: n })
  }
  if (s.running) return s.error ? t('session.errored', { error: s.error }) : t('session.live')
  return t('session.dormant')
}

/** The status states a compact header tab (nav strip / titlebar tabs) can
 *  carry as a trailing marker. 'working' is included so the fold is TOTAL — an
 *  actively-working session must show the working marker on a tab instead of
 *  falling through every branch and rendering unmarked.
 *  A plain live/idle session still yields null: marker-free reads as "normal",
 *  keeping the working spinner and the unread badge as the only attention
 *  signals in the healthy case. */
export type TabDotStatus = 'working' | 'dormant' | 'ended' | 'waiting' | 'err'

/** The full `.session-status-dot.status-*` modifier vocabulary rendered by the
 *  shared status marker, including the sidebar-only `unread` badge and the
 *  team surfaces' `live` state. Every producer and the SessionStatusDot prop
 *  share this union so a typo cannot silently degrade to the base muted dot. */
export type SessionDotStatus = TabDotStatus | 'unread' | 'live'

/** Which status a header tab should surface, or null for none. Distilled
 *  through statusClass() — the shared pure fold behind the sidebar's status
 *  vocabulary — so a tab and a sidebar card follow the same precedence.
 *  Class names are the sidebar's `.session-status-dot.status-*` palette;
 *  statusClass's 'terminated' maps to that CSS vocabulary's 'ended' (same
 *  signal, the sidebar's class name). Resume-in-flight is folded by the
 *  components (they hold App's resuming set; SessionInfo does not carry it). */
export function tabDotStatus(s: SessionInfo): TabDotStatus | null {
  const cls = statusClass(s)
  if (cls === 'terminated') return 'ended'
  if (cls === 'working' || cls === 'dormant' || cls === 'waiting' || cls === 'err') return cls
  return null
}

/** Structured model/count line shared by the hover text of every session
 *  surface. Parts stay separate so the renderer can pill each value; the
 *  hover card must not re-split a joined string. */
export interface SessionHoverMeta {
  model: string
  messages: string
  viewers: string | null
}

function sessionMetaParts(s: SessionInfo, t: TFunction<'status'>): SessionHoverMeta {
  return {
    model: shortenModel(s.model, t),
    messages: t.plural('session.meta.messages', s.messageCount, { count: s.messageCount }),
    viewers: s.subscribers > 0
      ? t.plural('session.meta.viewers', s.subscribers, { count: s.subscribers })
      : null,
  }
}

/** Structured hover detail for a session surface. `statusText` lets a caller
 *  fold in App-only state the SessionInfo does not carry (a resume in flight),
 *  keeping the hover wording in step with the dot it explains. The error is
 *  kept separately so the renderer can style it; it is non-null only when the
 *  higher-precedence status text does not already include it. */
export interface SessionHoverModel {
  status: string
  error: string | null
  cwd: string | null
  meta: SessionHoverMeta
}

export function sessionHoverModel(
  s: SessionInfo,
  t: TFunction<'status'>,
  statusText = statusLabel(s, t),
): SessionHoverModel {
  return {
    status: statusText,
    error: s.error != null && !statusText.includes(s.error) ? s.error : null,
    cwd: s.cwd !== undefined && s.cwd !== '' ? s.cwd : null,
    meta: sessionMetaParts(s, t),
  }
}

/** Session status class → `.session-status-dot` modifier; terminated renders as `ended`. */
export function teamMemberDotModifier(s: SessionInfo): SessionDotStatus {
  const cls = statusClass(s)
  return cls === 'terminated' ? 'ended' : cls
}

/** Trim namespace prefixes and long version tails so a model name fits
 *  in a tight header chip. "claude-sonnet-4-5-20251101" → "sonnet-4-5";
 *  "xiaomi/mimo-v2.5-pro" → "mimo-v2.5-pro". Undefined → "default". */
export function shortenModel(name: string | undefined, t?: TFunction<'status'>): string {
  if (!name) return t ? t('session.model.default') : 'default'
  const bare = name.split('/').pop() ?? name
  const stripped = bare
    .replace(/^claude-/, '')
    // Strip trailing YYYYMMDD release dates ("-20251101").
    .replace(/-\d{8}$/, '')
  return stripped.length > 22 ? stripped.slice(0, 20) + '…' : stripped
}
