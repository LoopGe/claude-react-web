// The turn-tail action row (turn-tail spec, 2026-11-30): replaces the retired
// result divider. Left-aligned ghost actions (copy / fork / rewind) + a usage
// pill whose hover card carries the exact per-turn accounting + a context
// occupancy pill, closed by the turn's compact date-aware clock (the agent
// message's time lives at its END; the full stamp rides the clock's hover).
// Fail-closed throughout: a missing datum hides its control, never guesses a
// number. Status words appear only for interrupted turns — a quiet row IS the
// success signal.

import { useRef } from 'react'
import type { SdkMessage } from '../../types'
import type { TranscriptKey } from '../../../shared/i18n/dictionaries/en/transcript'
import { useT } from '../../i18n/useT'
import { isEmptyResultFrame, localCommandOf } from '../../../shared/results.js'
import { useCopy } from '../../hooks/useCopy'
import { formatCompactTimestamp, formatFullTimestamp } from '../../utils/format'
import { formatApiErrorForDisplay } from '../../utils/format-error'
import { HoverHint } from '../HoverHint'
import { HoverPopover } from '../HoverPopover'
import { IconCopy, IconGitFork, IconRotateCcw, IconScissors } from '../icons/ToolIcons'

const exact = (n: number): string => n.toLocaleString('en-US')

/** Human explanations for `SDKStartupFailureReason` — why Claude Code refused
 *  to start. Moved here from the retired result footer (turn-tail spec); the
 *  startup pill shows the cause on hover instead of a bare error subtype. */
const STARTUP_FAILURE_LABELS: Record<string, TranscriptKey> = {
  org_pin_api_key_conflict: 'turn.startup.orgPinApiKeyConflict',
  provider_not_allowed: 'turn.startup.providerNotAllowed',
  org_verify_failed: 'turn.startup.orgVerifyFailed',
  org_pin_mismatch: 'turn.startup.orgPinMismatch',
  managed_settings_invalid: 'turn.startup.managedSettingsInvalid',
  remote_settings_required_unavailable: 'turn.startup.remoteSettingsRequiredUnavailable',
  org_config_required_unavailable: 'turn.startup.orgConfigRequiredUnavailable',
  org_config_refused: 'turn.startup.orgConfigRefused',
  gateway_signin_required: 'turn.startup.gatewaySigninRequired',
  gateway_access_denied: 'turn.startup.gatewayAccessDenied',
  proxy_invalid: 'turn.startup.proxyInvalid',
  temp_dir_unusable: 'turn.startup.tempDirUnusable',
  cwd_unavailable: 'turn.startup.cwdUnavailable',
  shell_tool_missing: 'turn.startup.shellToolMissing',
  session_held_by_background: 'turn.startup.sessionHeldByBackground',
  worktree_resume_refused: 'turn.startup.worktreeResumeRefused',
  worktree_unverified: 'turn.startup.worktreeUnverified',
  cli_version_too_old: 'turn.startup.cliVersionTooOld',
  bypass_root: 'turn.startup.bypassRoot',
}

interface ResultUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

function DatabaseGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
      <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
    </svg>
  )
}

/* Context-occupancy glyph: a progress ring whose filled arc IS the usage
   percentage — the same pathLength-100 dash technique as the ContextOrb
   (chat.css `.ctx-orb-ring`), rotated so the arc starts at 12 o'clock. Track
   rides --border, the fill rides currentColor so it stays in the muted ink
   family beside DatabaseGlyph. 15px box matches the row's action-button icons. */
function ContextGlyph({ percentage }: { percentage: number }) {
  const pct = Math.max(0, Math.min(100, percentage))
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden>
      <g transform="rotate(-90 12 12)">
        <circle cx="12" cy="12" r="9" stroke="var(--border)" strokeWidth="3" />
        <circle
          cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3"
          strokeLinecap="round" pathLength={100}
          strokeDasharray="100" strokeDashoffset={100 - pct}
        />
      </g>
    </svg>
  )
}

export function TurnTailRow({
  sessionId,
  msg,
  anchors,
  forkAnchorUuid,
  forkIsTurnEnd,
  copyTextForTurn,
  onForkTurn,
  onRewindTurn,
  isRewindable,
  onDiscardTurn,
  isDiscardable,
}: {
  sessionId: string
  msg: SdkMessage
  anchors: { userUuid: string | null; assistantUuid: string | null }
  /** Chat-resolved safe fork anchor: the turn's last assistant on a success
   *  turn, the previous completed turn's anchor on an interrupted one. */
  forkAnchorUuid: string | null
  forkIsTurnEnd: boolean
  /** Resolves the turn's last assistant text for the copy button. The row
   *  owns the clipboard affordance (useCopy: copied ink + failure toast). */
  copyTextForTurn?: (assistantUuid: string) => string | null
  onForkTurn?: (assistantUuid: string) => void
  onRewindTurn?: (userUuid: string) => void
  isRewindable?: (userUuid: string) => boolean
  /** Discard this turn and everything after it (replaces the former
   *  right-click menu item). Only rendered for recorded discard anchors —
   *  successfully completed turns' last assistant message. */
  onDiscardTurn?: (assistantUuid: string) => void
  isDiscardable?: (assistantUuid: string) => boolean
}) {
  const t = useT('transcript')
  const usageRef = useRef<HTMLSpanElement>(null)
  const { copied, copy } = useCopy()
  if (isEmptyResultFrame(msg)) return null

  const isInterrupted =
    msg.terminal_reason === 'aborted_streaming'
    || msg.terminal_reason === 'aborted_tools'
    || msg.terminal_reason === 'session_ended'
  // A failed turn (native reason:'error', error_max_turns, …) is NOT a quiet
  // success: with the green ok tick retired, silence would actively mislabel
  // it. Danger pill + truncated error text, full text on hover.
  const isError = msg.is_error === true && !isInterrupted
  const errorText = isError && typeof msg.result === 'string' ? msg.result : ''
  // The row is one line: show only the provider envelope's status
  // (`Anthropic API <status>`) instead of the raw escaped JSON; `errorText`
  // remains the hover payload.
  const errorDisplayText = errorText ? formatApiErrorForDisplay(errorText) : ''

  const usage = (msg as { usage?: ResultUsage }).usage
  const input = usage?.input_tokens ?? 0
  const output = usage?.output_tokens ?? 0
  const cacheRead = usage?.cache_read_input_tokens
  const cacheCreation = usage?.cache_creation_input_tokens
  const total = input + output + (cacheRead ?? 0) + (cacheCreation ?? 0)
  const promptTotal = input + (cacheRead ?? 0) + (cacheCreation ?? 0)
  const cacheHit =
    typeof cacheRead === 'number' && promptTotal > 0
      ? Math.round((cacheRead / promptTotal) * 100)
      : null

  const durMs = typeof msg.duration_ms === 'number' ? Math.round(msg.duration_ms) : null
  const dur = durMs == null ? null : durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}s` : `${durMs}ms`

  const ctx = msg.context_usage_lite
  const localCommand = localCommandOf(msg)
  const resumeReason = typeof (msg as { resume_reason?: unknown }).resume_reason === 'string'
  const startupReason = typeof (msg as { startup_failure_reason?: unknown }).startup_failure_reason === 'string'
    ? String((msg as { startup_failure_reason?: unknown }).startup_failure_reason)
    : null

  const showCopy = anchors.assistantUuid != null && copyTextForTurn != null
  const showFork = forkAnchorUuid != null && onForkTurn != null
  const showRewind = anchors.userUuid != null && onRewindTurn != null && (isRewindable?.(anchors.userUuid) ?? false)
  const showDiscard = anchors.assistantUuid != null && onDiscardTurn != null && (isDiscardable?.(anchors.assistantUuid) ?? false)

  return (
    <div className="turn-tail" data-session-id={sessionId} aria-label={isInterrupted ? t('turn.ariaInterrupted') : isError ? t('turn.ariaFailed') : t('turn.ariaComplete')}>
      {isInterrupted && <span className="pill turn-tail-warn">{t('turn.interrupted')}</span>}
      {isError && <span className="pill turn-tail-danger">{t('turn.error')}</span>}
      {errorText && (
        <HoverHint label={errorText} side="top">
          <span className="turn-tail-text">{errorDisplayText}</span>
        </HoverHint>
      )}
      {showCopy && (
        <button
          type="button"
          className={`icon-btn${copied ? ' copied' : ''}`}
          title={t('turn.copyReply')}
          onClick={() => {
            const text = copyTextForTurn!(anchors.assistantUuid!)
            if (text) void copy(() => text)
          }}
        >
          <IconCopy size={16} aria-hidden />
        </button>
      )}
      {showFork && (
        <button
          type="button"
          className="icon-btn"
          title={forkIsTurnEnd ? t('turn.forkHere') : t('turn.forkLastCompleted')}
          onClick={() => onForkTurn!(forkAnchorUuid!)}
        >
          <IconGitFork size={16} aria-hidden />
        </button>
      )}
      {showRewind && (
        <button type="button" className="icon-btn" title={t('turn.rewind')} onClick={() => onRewindTurn!(anchors.userUuid!)}>
          <IconRotateCcw size={16} aria-hidden />
        </button>
      )}
      {showDiscard && (
        <button
          type="button"
          className="icon-btn turn-tail-discard"
          title={t('turn.discard')}
          onClick={() => onDiscardTurn!(anchors.assistantUuid!)}
        >
          <IconScissors size={16} aria-hidden />
        </button>
      )}
      <span className="turn-tail-pills">
        {total > 0 && (
          <span className="turn-tail-usage" ref={usageRef} tabIndex={0} aria-label={t('turn.usageDetails')}>
            <DatabaseGlyph />
          </span>
        )}
        {total > 0 && (
          <HoverPopover triggerRef={usageRef} side="top" align="start">
            <div className="turn-tail-detail">
              <div className="turn-tail-detail-title">
                <span>{t('turn.usage')}</span>
                <span>{exact(total)}</span>
              </div>
              <dl>
                {cacheHit != null && (<><dt>{t('turn.cacheHit')}</dt><dd>{cacheHit}%</dd></>)}
                <dt>{t('turn.uncachedInput')}</dt><dd>{exact(input)}</dd>
                {typeof cacheRead === 'number' && (<><dt>{t('turn.cacheRead')}</dt><dd>{exact(cacheRead)}</dd></>)}
                {typeof cacheCreation === 'number' && (<><dt>{t('turn.cacheWrite')}</dt><dd>{exact(cacheCreation)}</dd></>)}
                <dt>{t('turn.output')}</dt><dd>{exact(output)}</dd>
                {dur != null && (<><dt>{t('turn.duration')}</dt><dd>{dur}</dd></>)}
                {typeof msg.num_turns === 'number' && (<><dt>{t('turn.apiRoundTrips')}</dt><dd>{msg.num_turns}</dd></>)}
              </dl>
            </div>
          </HoverPopover>
        )}
        {ctx && (
          <span
            className="turn-tail-ctx"
            tabIndex={0}
            aria-label={t('turn.contextUsageAria', { pct: Math.round(ctx.percentage), total: exact(ctx.totalTokens), max: exact(ctx.maxTokens) })}
          >
            <span className="turn-tail-ctx-ring"><ContextGlyph percentage={ctx.percentage} /></span>
            {/* Mounted but collapsed at rest (max-width 0); hover animates it
                open rightward. aria-hidden so AT reads the container's label,
                not the visually-hidden duplicate. */}
            <span className="turn-tail-ctx-detail" aria-hidden="true">
              {Math.round(ctx.percentage)}% · {exact(ctx.totalTokens)} / {exact(ctx.maxTokens)}
            </span>
          </span>
        )}
        {localCommand && <span className="pill turn-tail-provenance">/{localCommand}</span>}
        {resumeReason && <span className="pill turn-tail-provenance">{t('turn.resumed')}</span>}
        {startupReason && (
          <HoverHint label={STARTUP_FAILURE_LABELS[startupReason] ? t(STARTUP_FAILURE_LABELS[startupReason]) : startupReason} side="top">
            <span className="pill turn-tail-warn">{t('turn.startupFailed')}</span>
          </HoverHint>
        )}
      </span>
      {/* The agent message's clock lives at its END (the turn tail) rather
          than on the card body's hover: same contract as DSH's
          `clock: 'end'` icon-row placement. Compact + date-aware at rest;
          the full date+time rides the hover hint. Fail-closed on frames
          without a stamp. */}
      {msg.receivedAt != null && (
        <HoverHint label={formatFullTimestamp(msg.receivedAt)} side="top" align="end">
          <span className="turn-tail-clock" tabIndex={0}>{formatCompactTimestamp(msg.receivedAt)}</span>
        </HoverHint>
      )}
    </div>
  )
}