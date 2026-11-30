// The turn-tail action row (turn-tail spec, 2026-11-30): replaces the retired
// result divider. Left-aligned ghost actions (copy / fork / rewind) + a usage
// pill whose hover card carries the exact per-turn accounting + a context
// occupancy pill. Fail-closed throughout: a missing datum hides its control,
// never guesses a number. Status words appear only for interrupted turns —
// a quiet row IS the success signal.

import { useRef } from 'react'
import type { SdkMessage } from '../../types'
import { formatTokens } from '../../utils/format'
import { isEmptyResultFrame, localCommandOf } from '../../../shared/results.js'
import { HoverHint } from '../HoverHint'
import { HoverPopover } from '../HoverPopover'
import { IconCopy, IconGitFork, IconRotateCcw } from '../icons/ToolIcons'

const exact = (n: number): string => n.toLocaleString('en-US')

interface ResultUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

function DatabaseGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
      <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
    </svg>
  )
}

export function TurnTailRow({
  sessionId,
  msg,
  anchors,
  forkAnchorUuid,
  forkIsTurnEnd,
  onCopyTurn,
  onForkTurn,
  onRewindTurn,
  isRewindable,
}: {
  sessionId: string
  msg: SdkMessage
  anchors: { userUuid: string | null; assistantUuid: string | null }
  /** Chat-resolved safe fork anchor: the turn's last assistant on a success
   *  turn, the previous completed turn's anchor on an interrupted one. */
  forkAnchorUuid: string | null
  forkIsTurnEnd: boolean
  onCopyTurn?: (assistantUuid: string) => void
  onForkTurn?: (assistantUuid: string) => void
  onRewindTurn?: (userUuid: string) => void
  isRewindable?: (userUuid: string) => boolean
}) {
  const usageRef = useRef<HTMLButtonElement>(null)
  if (isEmptyResultFrame(msg)) return null

  const isInterrupted =
    msg.terminal_reason === 'aborted_streaming' || msg.terminal_reason === 'aborted_tools'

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

  const showCopy = anchors.assistantUuid != null && onCopyTurn != null
  const showFork = forkAnchorUuid != null && onForkTurn != null
  const showRewind = anchors.userUuid != null && onRewindTurn != null && (isRewindable?.(anchors.userUuid) ?? false)

  return (
    <div className="turn-tail" data-session-id={sessionId} aria-label={isInterrupted ? 'turn interrupted' : 'turn complete'}>
      {isInterrupted && <span className="pill turn-tail-warn">! interrupted</span>}
      {showCopy && (
        <button type="button" className="icon-btn" title="Copy reply" onClick={() => onCopyTurn!(anchors.assistantUuid!)}>
          <IconCopy size={15} aria-hidden />
        </button>
      )}
      {showFork && (
        <button
          type="button"
          className="icon-btn"
          title={forkIsTurnEnd ? 'Fork from here' : 'Fork from last completed turn'}
          onClick={() => onForkTurn!(forkAnchorUuid!)}
        >
          <IconGitFork size={15} aria-hidden />
        </button>
      )}
      {showRewind && (
        <button type="button" className="icon-btn" title="Rewind files to this turn" onClick={() => onRewindTurn!(anchors.userUuid!)}>
          <IconRotateCcw size={15} aria-hidden />
        </button>
      )}
      <span className="turn-tail-pills">
        {total > 0 && (
          <button type="button" className="pill turn-tail-usage" ref={usageRef} aria-label="Turn usage details">
            <DatabaseGlyph />
            {formatTokens(total)} tok
          </button>
        )}
        {total > 0 && (
          <HoverPopover triggerRef={usageRef} side="top" align="start">
            <div className="turn-tail-detail">
              <div className="turn-tail-detail-title">
                <span>Turn usage</span>
                <span>{exact(total)}</span>
              </div>
              <dl>
                {cacheHit != null && (<><dt>Cache hit</dt><dd>{cacheHit}%</dd></>)}
                <dt>Uncached input</dt><dd>{exact(input)}</dd>
                {typeof cacheRead === 'number' && (<><dt>Cache read</dt><dd>{exact(cacheRead)}</dd></>)}
                {typeof cacheCreation === 'number' && (<><dt>Cache write</dt><dd>{exact(cacheCreation)}</dd></>)}
                <dt>Output</dt><dd>{exact(output)}</dd>
                {dur != null && (<><dt>Duration</dt><dd>{dur}</dd></>)}
                {typeof msg.num_turns === 'number' && (<><dt>API round-trips</dt><dd>{msg.num_turns}</dd></>)}
              </dl>
            </div>
          </HoverPopover>
        )}
        {ctx && (
          <HoverHint label={`${exact(ctx.totalTokens)} / ${exact(ctx.maxTokens)} tokens`} side="top">
            <span className="pill turn-tail-ctx">ctx {Math.round(ctx.percentage)}%</span>
          </HoverHint>
        )}
        {localCommand && <span className="pill turn-tail-provenance">/{localCommand}</span>}
        {resumeReason && <span className="pill turn-tail-provenance">resumed</span>}
        {startupReason && (
          <HoverHint label={startupReason} side="top">
            <span className="pill turn-tail-warn">startup failed</span>
          </HoverHint>
        )}
      </span>
    </div>
  )
}