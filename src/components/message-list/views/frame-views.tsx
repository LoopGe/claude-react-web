// Leaf renderers for individual transcript frames (L4).
//
// One small component per SDK frame shape: system notices, retry/rate-limit
// dividers, bash cards, memory recall, compact boundaries, and so on. These are
// pure presentation — they take an `SdkMessage` (or a narrow slice of one) and
// return markup. `MessageView` owns the dispatch that picks among them.
//
// Split out of MessageList so the container is readable; no logic changed.

import { useT } from '../../../i18n/useT'
import type { TranscriptKey } from '../../../../shared/i18n/dictionaries/en/transcript'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Markdown } from '../../Markdown'
import { AnsiText } from '../../AnsiText'
import { HoverHint } from '../../HoverHint'
import { StatusRow } from '../StatusRow'
import type { SdkMessage } from '../../../types'
import { formatClockTime, formatTokens } from '../../../utils/format'
import { IconBrain, IconChevronDown, IconCircleDot, IconScissors, IconSquare, IconTerminal } from '../../icons/ToolIcons'
import { ToolCard } from '../../ToolCard'
import { AnimatedCollapse, AnimatedDetails } from '../../AnimatedCollapse'
import { countMatches } from '../../../search'
import { renderMatchMarks } from '../../../utils/highlight-matches'
import { monitorEventTitle, type MonitorEventBatch } from '../../../../shared/user-frames.js'
import { extractTag } from '../rendering'

/** Render a `!` bash-mode synthetic message. Parses <bash-input>,
 *  <bash-exit code="...">, <bash-stdout>, <bash-stderr> tags and shows the
 *  command + output in the SAME ToolCard anatomy as the model's Bash tool
 *  card (terminal icon + `$ command` title + copy action). The exit code
 *  rides a semantic chip beside the shared status badge; while the command
 *  is in flight the badge spins and a Stop action (Ctrl-C analogue) sits in
 *  the actions cluster. Output keeps the labelled stdout/stderr regions. */
const BASH_MSG_FOLD_THRESHOLD = 240
const BASH_MSG_PREVIEW_LINES = 3
const BASH_MSG_SINGLE_LINE_PREVIEW = 200

export function BashMessage({ text, sending, onAbort, searchQuery, activeMatchInItem }: {
  text: string
  sending?: boolean
  onAbort?: () => void
  searchQuery?: string
  activeMatchInItem?: number
}) {
  const t = useT('transcript')
  const command = extractTag(text, 'bash-input') ?? ''
  // Same fold shape as BashToolView: long/multiline commands collapse to a
  // preview title + a "show full command" details body.
  const cmdLines = command.split('\n')
  const tooLong = command.length > BASH_MSG_FOLD_THRESHOLD || cmdLines.length > BASH_MSG_PREVIEW_LINES
  const isSingleLineLong = cmdLines.length === 1 && command.length > BASH_MSG_FOLD_THRESHOLD
  const previewText = isSingleLineLong
    ? command.slice(0, BASH_MSG_SINGLE_LINE_PREVIEW) + '…'
    : cmdLines.slice(0, BASH_MSG_PREVIEW_LINES).join('\n')
  const remainingLines = cmdLines.length - BASH_MSG_PREVIEW_LINES
  const foldHint = remainingLines > 0
    ? t.plural('diff.moreLines', remainingLines, { count: remainingLines, total: cmdLines.length })
    : t('cmd.showFull', { chars: command.length })
  const stdout = extractTag(text, 'bash-stdout')
  const stderr = extractTag(text, 'bash-stderr')
  const q = searchQuery?.trim()
  const hasSearch = Boolean(q)
  const bodyRef = useRef<HTMLDivElement>(null)

  // Determine which AnsiText (stdout / stderr) contains the active match
  // and what its local index is. Matches in the command itself are skipped
  // (the <code> element doesn't go through AnsiText).
  const { stdoutActiveIdx, stderrActiveIdx } = useMemo(() => {
    if (!q || activeMatchInItem == null || activeMatchInItem < 0) return { stdoutActiveIdx: undefined, stderrActiveIdx: undefined }
    const cmdMatches = countMatches(command, q)
    const stdoutMatches = stdout ? countMatches(stdout, q) : 0
    let remaining = activeMatchInItem - cmdMatches
    if (remaining < 0) return { stdoutActiveIdx: undefined, stderrActiveIdx: undefined }
    if (remaining < stdoutMatches) return { stdoutActiveIdx: remaining, stderrActiveIdx: undefined }
    remaining -= stdoutMatches
    if (stderr && remaining < countMatches(stderr, q)) return { stdoutActiveIdx: undefined, stderrActiveIdx: remaining }
    return { stdoutActiveIdx: undefined, stderrActiveIdx: undefined }
  }, [command, stdout, stderr, q, activeMatchInItem])

  // Scroll the active search <mark> into view inside the (potentially
  // scrollable) stdout/stderr <pre> containers.
  useEffect(() => {
    if (!hasSearch) return
    const el = bodyRef.current
    if (!el) return
    const active = el.querySelector('.search-hl-active')
    if (active) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  })
  // <bash-exit code="0" timedOut="true" interrupted="true" truncated="true" />
  const exitMatch = text.match(/<bash-exit\s+code="(-?\d+)"([^/]*)\/?>/)
  const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : null
  const exitAttrs = exitMatch?.[2] ?? ''
  const timedOut = exitAttrs.includes('timedOut="true"')
  const interrupted = exitAttrs.includes('interrupted="true"')
  const truncated = exitAttrs.includes('truncated="true"')
  // In flight until the server injects the result: the optimistic placeholder
  // (sending) and the acknowledged-but-unanswered frame (no stdout AND no exit
  // marker) both spin. A settled command with empty output carries bash-exit.
  const pending = !sending && stdout === null && exitCode === null
  const running = sending || pending
  const ok = exitCode === 0
  const status = running ? 'running' as const : ok ? 'success' as const : 'error' as const
  return (
    <ToolCard
      icon={<IconTerminal size={14} />}
      title={
        <span className="bash-tool-line" title={command}>
          <span className="bash-tool-prompt" aria-hidden>$</span>
          <code className="bash-tool-command">{tooLong ? previewText : command}</code>
        </span>
      }
      chips={exitCode !== null ? (
        <span className={`pill bash-msg-exit ${ok ? 'ok' : 'err'}`}>
          {timedOut ? t('msg.timeout') : interrupted ? t('msg.interrupted') : t('msg.exitCode', { code: exitCode })}
        </span>
      ) : undefined}
      status={status}
      actions={running && onAbort ? (
        <HoverHint label={t('msg.stopHint')} side="top">
          <button
            type="button"
            className="action-btn bash-msg-abort"
            onClick={onAbort}
            aria-label={t('msg.stopAria')}
          >
            <IconSquare size={11} />
            <span>{t('msg.stop')}</span>
          </button>
        </HoverHint>
      ) : undefined}
      copyValue={() => command}
      copyLabel={t('copy.command')}
      className="tool-card-bash tool-card-bash-msg"
    >
      {(tooLong || stdout || stderr || running) ? (
        <div className="bash-msg-body" ref={bodyRef}>
          {tooLong && (
            <AnimatedDetails
              className="bash-tool-collapsible"
              summary={(
                <span className="bash-tool-fold-hint">
                  {foldHint}
                </span>
              )}
            >
              <pre className="bash-tool-full"><code>{command}</code></pre>
            </AnimatedDetails>
          )}
          {running ? (
            <span className="bash-msg-pending-text">{t('msg.running')}</span>
          ) : (
            <>
              {stdout && (
                <div className="bash-msg-out bash-msg-out--stdout">
                  <span className="bash-msg-out-label">{t('msg.stdout')}</span>
                  <pre className="bash-msg-pre"><AnsiText text={stdout} searchQuery={searchQuery} activeMatchIdx={stdoutActiveIdx} /></pre>
                </div>
              )}
              {stderr && (
                <div className="bash-msg-out bash-msg-out--stderr">
                  <span className="bash-msg-out-label">{t('msg.stderr')}</span>
                  <pre className="bash-msg-pre"><AnsiText text={stderr} searchQuery={searchQuery} activeMatchIdx={stderrActiveIdx} /></pre>
                </div>
              )}
              {truncated && <div className="bash-msg-truncated">{t('msg.outputTruncated')}</div>}
            </>
          )}
        </div>
      ) : null}
    </ToolCard>
  )
}

/** Recap card — the compact event's two frames fused into ONE ToolCard.
 *
 *  `system/compact_boundary` carries the metadata (trigger, token counts,
 *  duration); the user-role `isCompactSummary` frame that follows carries
 *  the prose summary. The divider row is gone (user decision 2026-11-30):
 *  the boundary renders the card with its stats chips and no body, and the
 *  summary frame renders the same card with the body — the boundary row
 *  is dropped whenever its summary is in the window (transcript-rows.ts),
 *  so the pair reads as one event. A boundary whose summary is paged out
 *  keeps its stats-only card: fail-visible, never dropped.
 *
 *  The body folds with the SAME AnimatedDetails affordance as tool results
 *  (peek summary line, click to expand) — no bespoke Show/Hide button. */
/** The fused recap card. Named for the compact event it renders: the
 *  boundary frame's metadata + the summary frame's body, one ToolCard. */
export function RecapCard({ msg, summaryText, boundary, searchQuery, activeMatchIdx }: {
  msg: SdkMessage
  summaryText?: string
  boundary?: SdkMessage
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const t = useT('transcript')
  // The metadata lives on the boundary frame; when the summary frame
  // renders the fused card, MessageView hands the boundary in explicitly.
  const msgShape = (boundary ?? msg) as { handoff?: boolean; compact_metadata?: {
    trigger?: 'manual' | 'auto'
    pre_tokens?: number
    post_tokens?: number
    duration_ms?: number
  } }
  const meta = msgShape.compact_metadata ?? {}
  // App-level marker the server sets on the SYNTHETIC boundary it fabricates
  // for /handoff (SessionManager.seedCompactSummary) — the CLI never emits it.
  const handoff = msgShape.handoff === true
  const pre = typeof meta.pre_tokens === 'number' ? meta.pre_tokens : undefined
  const post = typeof meta.post_tokens === 'number' ? meta.post_tokens : undefined
  const trigger = meta.trigger === 'manual' ? 'manual' : 'auto'
  const title = handoff ? t('recap.handoff') : trigger === 'manual' ? t('recap.manual') : t('recap.auto')
  const hasPair = pre !== undefined && pre > 0 && post !== undefined
  const chips = (
    <>
      {hasPair && (
        <span className="pill tool-chip" title={t('recap.beforeAfterTitle')}>
          {formatTokens(pre)} → {formatTokens(post)}
        </span>
      )}
      {handoff && pre !== undefined && pre > 0 && post === undefined && (
        <span className="pill tool-chip" title={t('recap.carriedTitle')}>
          {t('recap.carried', { tokens: formatTokens(pre) })}
        </span>
      )}
      {hasPair && (
        <span className="pill tool-chip tool-chip-accent">{t('recap.saved', { percent: Math.round(((pre - post!) / pre!) * 100) })}</span>
      )}
      {typeof meta.duration_ms === 'number' && (
        <span className="pill tool-chip">{t('recap.ms', { ms: Math.round(meta.duration_ms) })}</span>
      )}
    </>
  )
  const text = summaryText ?? ''
  const peek = text.slice(0, 140).replace(/\s+/g, ' ').trim()
  // Search parity with ToolResultDetails: a query force-opens the fold and
  // the BODY carries the marks + active ordinal (the index segments the
  // full markdown text once). The peek summary stays unmarked, exactly like
  // a tool result's collapsed summary line.
  const q = searchQuery?.trim()
  return (
    <ToolCard
      icon={<IconScissors size={14} />}
      title={title}
      chips={chips}
      hideStatus
      copyValue={text ? () => text : undefined}
      copyLabel={t('recap.copy')}
      className="tool-card-recap"
    >
      {text ? (
        <AnimatedDetails
          className="tool-result-details recap-details"
          summaryClassName="tool-result-summary"
          summary={peek || t('recap.show')}
          open={q ? true : undefined}
        >
          <div className="recap-body">
            <Markdown text={text} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
          </div>
        </AnimatedDetails>
      ) : null}
    </ToolCard>
  )
}


/** Renders `system/local_command_output` — the text output of CLI-local
 *  commands typed by the user in the composer (`/usage`, `/voice`, …).
 *  The body is a plain string at the top level (`msg.content`), rendered
 *  assistant-style via Markdown per the SDK docs. Defensive: a non-string
 *  body (future SDK shape change) renders a muted fallback instead of
 *  crashing. */
export function LocalCommandOutputView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const body = typeof msg.content === 'string' ? msg.content : ''
  if (!body) return null
  return (
    <ToolCard
      icon={<IconTerminal size={14} />}
      title={t('cmd.title')}
      hideStatus
      copyValue={() => body}
      copyLabel={t('cmd.copy')}
      className="tool-card-local-command"
    >
      <div className="local-command-output-body">
        <Markdown text={body} />
      </div>
    </ToolCard>
  )
}

/** Renders `system/permission_denied` — a tool call was auto-denied WITHOUT
 *  an interactive permission prompt (dontAsk / auto-mode classifier, deny
 *  rules, headless auto-deny). The interactive 'ask' path surfaces via the
 *  permission dialog; this card is the only visibility the non-interactive
 *  deny path gets. Single subdued line (result-divider style) so a cascade
 *  of denied calls doesn't flood the transcript; the full rejection message
 *  the model saw rides on hover. */
export function PermissionDeniedView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const m = msg as {
    tool_name?: unknown
    tool_use_id?: unknown
    agent_id?: unknown
    decision_reason_type?: unknown
    decision_reason?: unknown
    message?: unknown
  }
  const tool = typeof m.tool_name === 'string' && m.tool_name ? m.tool_name : 'tool'
  const reasonType = typeof m.decision_reason_type === 'string' ? m.decision_reason_type : undefined
  const reason = typeof m.decision_reason === 'string' ? m.decision_reason : undefined
  const detail = typeof m.message === 'string' ? m.message : undefined
  // 'rule' / 'mode' / 'classifier' / 'asyncAgent' — the deciding component.
  const reasonParts = [reasonType, reason].filter(Boolean).join(': ')
  return (
    <StatusRow
      tone="danger"
      mark={t('denied.mark')}
      text={`${tool}${reasonParts ? ` — ${reasonParts}` : ''}`}
      hoverText={detail}
      ariaLabel={t('denied.aria')}
    />
  )
}

/** Renders `system/informational` — a generic text banner from the loop
 *  (hook block reason, slash-command output, non-error status line). Level
 *  drives prominence: 'info'/'notice' render as muted single lines (no card
 *  chrome); 'suggestion'/'warning' get the card treatment shared by the other
 *  system cards (plugin-install / refusal-fallback) — an uppercase mono header
 *  + a semantic left accent bar, instead of a standalone glyph. `content` is
 *  plaintext per the SDK contract — render as text, not markdown. */
export function InformationalView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const m = msg as { content?: unknown; level?: unknown; prevent_continuation?: unknown }
  const body = typeof m.content === 'string' ? m.content : ''
  if (!body) return null
  const level = typeof m.level === 'string' ? m.level : 'info'
  const prominent = level === 'warning' || level === 'suggestion'
  const label = prominent ? level : null
  return (
    <div
      className={`msg informational${prominent ? ` informational--${level}` : ''}`}
      aria-label={t('msg.informationalAria', { level })}
    >
      {label && (
        <div className="msg-header">
          <span>{label}</span>
        </div>
      )}
      <span className="informational-body">{body}</span>
    </div>
  )
}

/** Renders `system/model_refusal_fallback` — the primary model refused and
 *  the turn was retried once on the fallback model (the swap persists for
 *  the session). The refused leg's already-streamed partial messages are
 *  evicted by the reducer (retracted_message_uuids / assistant supersedes),
 *  so this card is the canonical record of what happened. `content` is the
 *  CLI's banner text; api_refusal_explanation is unstable prose shown as the
 *  detail line. */
export function ModelRefusalFallbackView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const m = msg as {
    original_model?: unknown
    fallback_model?: unknown
    content?: unknown
    api_refusal_explanation?: unknown
    api_refusal_category?: unknown
  }
  const from = typeof m.original_model === 'string' && m.original_model ? m.original_model : t('refusal.primaryModel')
  const to = typeof m.fallback_model === 'string' && m.fallback_model ? m.fallback_model : t('refusal.fallbackModel')
  const body = typeof m.content === 'string' ? m.content : ''
  const explanation = typeof m.api_refusal_explanation === 'string' ? m.api_refusal_explanation : undefined
  const category = typeof m.api_refusal_category === 'string' ? m.api_refusal_category : undefined
  return (
    <div className="msg refusal-fallback" aria-label={t('refusal.ariaFallback')}>
      <div className="msg-header">
        <span>
          {t('refusal.fallbackText', { from, to })}
          {category ? ` (${category})` : ''}
        </span>
      </div>
      {body && <div className="refusal-fallback-body">{body}</div>}
      {explanation && (
        <HoverHint label={explanation} side="top" align="start">
          <div className="refusal-fallback-detail">{explanation}</div>
        </HoverHint>
      )}
    </div>
  )
}

/** Renders `system/model_refusal_no_fallback` — the primary model ended the
 *  stream with stop_reason "refusal" and NO retry ran (no fallback model is
 *  configured, or per-category routing declined the retry). Unlike
 *  model_refusal_fallback there is no retried leg, so no uuids are evicted —
 *  this card is the transcript's record of why the turn ended. `content` is
 *  the CLI's banner text; api_refusal_explanation is unstable prose shown as
 *  the detail line. */
export function ModelRefusalNoFallbackView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const m = msg as {
    original_model?: unknown
    content?: unknown
    api_refusal_explanation?: unknown
    api_refusal_category?: unknown
  }
  const from = typeof m.original_model === 'string' && m.original_model ? m.original_model : t('refusal.primaryModel')
  const body = typeof m.content === 'string' ? m.content : ''
  const explanation = typeof m.api_refusal_explanation === 'string' ? m.api_refusal_explanation : undefined
  const category = typeof m.api_refusal_category === 'string' ? m.api_refusal_category : undefined
  return (
    <div className="msg refusal-fallback" aria-label={t('refusal.ariaNoFallback')}>
      <div className="msg-header">
        <span>
          {t('refusal.noFallbackText', { from })}
          {category ? ` (${category})` : ''}
        </span>
      </div>
      {body && <div className="refusal-fallback-body">{body}</div>}
      {explanation && (
        <HoverHint label={explanation} side="top" align="start">
          <div className="refusal-fallback-detail">{explanation}</div>
        </HoverHint>
      )}
    </div>
  )
}

const PLUGIN_INSTALL_STATUSES = new Set(['started', 'installed', 'failed', 'completed'])

/** Renders `system/plugin_install` — the CLI's plugin install lifecycle signal
 *  (status: started → installed/completed, or failed). Rendered as a small
 *  status card so installs/failures surface in the transcript; the `status`
 *  drives the accent. `name`/`error` are optional per the SDK shape, so all
 *  fields are read defensively. */
export function PluginInstallView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const m = msg as { status?: unknown; name?: unknown; error?: unknown }
  const status = typeof m.status === 'string' && PLUGIN_INSTALL_STATUSES.has(m.status) ? m.status : 'started'
  const name = typeof m.name === 'string' && m.name ? m.name : undefined
  const error = typeof m.error === 'string' && m.error ? m.error : undefined
  const label =
    (status === 'installed' && t('plugin.installed')) ||
    (status === 'completed' && t('plugin.complete')) ||
    (status === 'failed' && t('plugin.failed')) ||
    t('plugin.installing')
  return (
    <div className={`msg plugin-install plugin-install--${status}`} aria-label={t('plugin.aria', { status })}>
      <div className="msg-header">
        <span>{label}</span>
        {name && <span className="plugin-install-name">{name}</span>}
      </div>
      {error && (
        <HoverHint label={error} side="top" align="start">
          <div className="plugin-install-error">{error}</div>
        </HoverHint>
      )}
    </div>
  )
}

/** Renders `tool_use_summary` — a compact one-line recap the CLI emits
 *  after a tool cascade (transcript compression). Subdued single line; the
 *  detailed tool cards above it are unaffected. */
export function ToolUseSummaryView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const summary = typeof msg.summary === 'string' ? msg.summary : ''
  if (!summary) return null
  return (
    <div className="msg tool-use-summary" aria-label={t('tool.summaryAria')}>
      <span className="tool-use-summary-mark" aria-hidden="true">{'Σ'}</span>
      <span className="tool-use-summary-body">{summary}</span>
    </div>
  )
}

/** Renders `system/memory_recall` — the auto-memory supervisor surfaced
 *  relevant memories into the current turn. Mirrors the CLI's
 *  "Recalled from memory" attachment so users can see what context was
 *  injected.
 *
 *  Entries are hairline-separated rows on the card body's own ground (one
 *  containment layer, never a card inside a card), so the list speaks the
 *  same language as the other in-card lists (FindingsCard, TurnChangesCard).
 *
 *  Select-mode file-backed entries carry only a path (the CLI lazy-loads
 *  bodies); this app deliberately has no memory-file read API, so those
 *  render as filename + scope badge with the full path on hover.
 *  Synthesize-mode entries and organization-scope URLs carry `content`,
 *  which renders as markdown. The `<synthesis:DIR>` sentinel path is shown
 *  as a "Synthesized summary" card with DIR as the source — never as a
 *  path. */
const MEMORY_RECALL_HEAD_ROWS = 4
const SYNTHESIS_PATH_RE = /^<synthesis:(.+)>$/

function memoryRecallPathLabel(path: string): { label: string; synthesisDir?: string } {
  const m = SYNTHESIS_PATH_RE.exec(path)
  if (m) return { label: m[1], synthesisDir: m[1] }
  // Organization-scope memories are https URLs — show the host, not the
  // (often very long) full URL.
  if (/^https:\/\//.test(path)) {
    try {
      return { label: new URL(path).hostname }
    } catch {
      /* fall through to basename handling */
    }
  }
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return { label: idx >= 0 ? path.slice(idx + 1) : path }
}

function MemoryRecallEntry({ entry }: { entry: { path: string; scope: string; content?: string } }) {
  const t = useT('transcript')
  const path = typeof entry.path === 'string' ? entry.path : String(entry?.path ?? '')
  const { label, synthesisDir } = memoryRecallPathLabel(path)
  const scope = String(entry?.scope ?? '')
  const content = typeof entry?.content === 'string' && entry.content ? entry.content : undefined
  if (synthesisDir !== undefined) {
    return (
      <li className="memory-recall-entry memory-recall-entry--synthesis" role="listitem">
        <div className="memory-recall-entry-head">
          <span className="memory-recall-name">{t('memory.synthesizedSummary')}</span>
          {scope && <span className={`pill memory-recall-scope memory-recall-scope--${scope}`}>{scope}</span>}
        </div>
        <div className="memory-recall-source">{synthesisDir}</div>
        {content && (
          <div className="memory-recall-body">
            <Markdown text={content} />
          </div>
        )}
      </li>
    )
  }
  return (
    <HoverHint label={path} side="top" align="start">
      <li className="memory-recall-entry" role="listitem">
      <div className="memory-recall-entry-head">
        <span className="memory-recall-name">{label || path}</span>
        {scope && <span className={`pill memory-recall-scope memory-recall-scope--${scope}`}>{scope}</span>}
      </div>
      {content && (
        <div className="memory-recall-body">
          <Markdown text={content} />
        </div>
      )}
    </li>
    </HoverHint>
  )
}

/** Stable row key across the fold split: the path when present, else the
 *  row's index in the FULL recall (the tail offsets its own indices). */
function memoryRecallRowKey(entry: { path?: unknown } | null | undefined, index: number): string {
  return `${index}-${typeof entry?.path === 'string' ? entry.path : index}`
}

export function MemoryRecallView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const memories = Array.isArray(msg.memories) ? msg.memories : []
  const [expanded, setExpanded] = useState(false)
  // The tail mounts on the first expand and unmounts again once the close
  // tween settles (TurnChangesCard's contract), so a folded recall keeps only
  // its visible rows in the DOM. unmountOnExit=false leaves the body's 0px
  // pin in place, so a second open still tweens from 0 instead of snapping.
  const [revealed, setRevealed] = useState(false)
  const hideRevealed = useCallback(() => { setRevealed(false) }, [])
  const listId = useId()
  const foldable = memories.length > MEMORY_RECALL_HEAD_ROWS
  const head = foldable ? memories.slice(0, MEMORY_RECALL_HEAD_ROWS) : memories
  const tail = foldable ? memories.slice(MEMORY_RECALL_HEAD_ROWS) : []
  const modeLabel = msg.mode === 'synthesize' ? t('memory.modeSynthesized') : t('memory.modeSelected')
  return (
    <ToolCard
      icon={<IconBrain size={14} />}
      title={t('memory.recalled')}
      chips={<span className="pill tool-chip">{modeLabel}</span>}
      hideStatus
      className="tool-card-memory-recall"
    >
      {memories.length > 0 ? (
        <>
          {/* One logical list across the fold boundary: the two <ul>s are
              presentation-only partitions, so AT still hears a single list. */}
          <div role="list" className="memory-recall-rows">
            <ul role="presentation" className="memory-recall-list">
              {head.map((entry, i) => (
                <MemoryRecallEntry key={memoryRecallRowKey(entry, i)} entry={entry} />
              ))}
            </ul>
            {foldable && (
              <AnimatedCollapse open={expanded} unmountOnExit={false} id={listId} onExitComplete={hideRevealed}>
                {revealed && (
                  <ul role="presentation" className="memory-recall-list" inert={!expanded}>
                    {tail.map((entry, i) => (
                      <MemoryRecallEntry
                        key={memoryRecallRowKey(entry, MEMORY_RECALL_HEAD_ROWS + i)}
                        entry={entry}
                      />
                    ))}
                  </ul>
                )}
              </AnimatedCollapse>
            )}
          </div>
          {foldable && (
            <button
              type="button"
              className="memory-recall-more"
              aria-expanded={expanded}
              aria-controls={listId}
              onClick={() => { setRevealed(true); setExpanded((v) => !v) }}
            >
              <IconChevronDown
                size={12}
                className={expanded ? 'memory-recall-more-chev open' : 'memory-recall-more-chev'}
              />
              {expanded ? t('memory.showLess') : t('memory.showAll', { count: memories.length })}
            </button>
          )}
        </>
      ) : null}
    </ToolCard>
  )
}

/** Display names for `rate_limit_event.rateLimitType`. Unknown values fall
 *  back to the raw string — new SDK enum members should still read OK. */
const RATE_LIMIT_TYPE_LABELS: Record<string, TranscriptKey> = {
  five_hour: 'rate.typeFiveHour',
  seven_day: 'rate.typeSevenDay',
  seven_day_opus: 'rate.typeSevenDayOpus',
  seven_day_sonnet: 'rate.typeSevenDaySonnet',
  seven_day_overage_included: 'rate.typeSevenDayOverageIncluded',
  overage: 'rate.typeOverage',
}

/** Display names for `rate_limit_event.overageDisabledReason` (why extra
 *  usage is unavailable). Same house pattern as RATE_LIMIT_TYPE_LABELS:
 *  known enum → prose, unknown → raw string. */
const OVERAGE_DISABLED_REASON_LABELS: Record<string, TranscriptKey> = {
  overage_not_provisioned: 'rate.reasonNotProvisioned',
  org_level_disabled: 'rate.reasonOrgDisabled',
  org_level_disabled_until: 'rate.reasonOrgDisabledTemp',
  out_of_credits: 'rate.reasonOutOfCredits',
  seat_tier_level_disabled: 'rate.reasonSeatTierDisabled',
  member_level_disabled: 'rate.reasonMemberDisabled',
  seat_tier_zero_credit_limit: 'rate.reasonZeroCreditLimit',
  group_zero_credit_limit: 'rate.reasonGroupZeroCreditLimit',
  member_zero_credit_limit: 'rate.reasonMemberZeroCreditLimit',
  org_service_level_disabled: 'rate.reasonServiceDisabled',
  no_limits_configured: 'rate.reasonNoLimitsConfigured',
  fetch_error: 'rate.reasonFetchError',
  unknown: 'rate.reasonUnknown',
}

/** `resetsAt`-style unit sniff shared by `resetsAt` and `overageResetsAt`:
 *  epoch seconds is the Anthropic convention (experimental API, unit
 *  undocumented), but ≥1e12 reads as milliseconds so a unit change degrades
 *  to a still-sane clock time instead of year 55000+. Returns epoch ms. */
function rateLimitResetMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value >= 1e12
      ? value
      : value * 1000
    : null
}

/** Inline card for `rate_limit_event` frames — a plan rate-limit state
 *  transition (`allowed` → `allowed_warning` → `rejected`). Static by
 *  design (unlike the WorkingBubble's RetryLabel): these windows reset on
 *  hour scales, so there is nothing meaningful to tick. `resetsAt` /
 *  `overageResetsAt` units are undocumented — pass them through
 *  rateLimitResetMs, never multiply by hand. */
export function RateLimitView({ msg }: { msg: SdkMessage }) {
  const t = useT('transcript')
  const info = msg.rate_limit_info ?? {}
  const status = info.status ?? 'allowed'
  const typeKey = info.rateLimitType ? RATE_LIMIT_TYPE_LABELS[info.rateLimitType] : undefined
  const kind = info.rateLimitType ? (typeKey ? t(typeKey) : info.rateLimitType) : undefined
  const util =
    typeof info.utilization === 'number' && Number.isFinite(info.utilization)
      ? Math.round(info.utilization)
      : undefined
  const resetsMs = rateLimitResetMs(info.resetsAt)
  const resets = resetsMs != null ? formatClockTime(resetsMs) : undefined
  const overageResetsMs = rateLimitResetMs(info.overageResetsAt)
  const overageResets = overageResetsMs != null ? formatClockTime(overageResetsMs) : undefined

  const tone = status === 'rejected' ? 'danger' : status === 'allowed_warning' ? 'warn' : 'ok'
  const mark = status === 'rejected' ? t('rate.markRejected') : status === 'allowed_warning' ? t('rate.markWarning') : t('rate.markOk')
  const parts: string[] = []
  if (kind) parts.push(kind)
  if (util !== undefined) parts.push(t('rate.util', { percent: util }))
  if (resets) parts.push(status === 'rejected' ? t('rate.blockedUntil', { time: resets }) : t('rate.resets', { time: resets }))
  if (info.isUsingOverage || info.overageInUse) parts.push(t('rate.usingExtra'))
  if (info.overageStatus) parts.push(String(info.overageStatus))
  // overageEnabled requires isUsingOverage on frames where credits burn, so
  // suppress the duplicate state fragment when 'using extra usage' fired.
  if (info.overageEnabled && !(info.isUsingOverage || info.overageInUse)) parts.push(t('rate.extraOn'))
  if (info.overageDisabledReason) {
    const reasonKey = OVERAGE_DISABLED_REASON_LABELS[info.overageDisabledReason]
    const reason = reasonKey ? t(reasonKey) : info.overageDisabledReason
    parts.push(t('rate.extraUnavailable', { reason }))
  }
  if (overageResets) parts.push(t('rate.extraResets', { time: overageResets }))

  return (
    <StatusRow
      tone={tone}
      mark={mark}
      text={parts.length > 0 ? parts.join(' · ') : undefined}
      ariaLabel={t('rate.aria')}
    />
  )
}

export const BottomOverlaySpacer = memo(function BottomOverlaySpacer({ height }: { height: number }) {
  return <div className="virtuoso-bottom-spacer" style={{ height }} aria-hidden />
})

/** ToolCard-anatomy card for a monitor EVENT batch — the visible leftover
 *  class of the task-notification visibility gate (no tool-use-id, `<event>`
 *  payload; both the CLI's disk-replayed batches and native's mid-turn
 *  injections). Folds into the launching Monitor's ToolGroupCard when the
 *  row model can attribute it (transcript-rows.ts); renders standalone
 *  otherwise. Header: the watch description (CLI `Monitor event: "…"`
 *  framing stripped) + an event-count chip; body: each event verbatim in a
 *  <pre> (raw stdout, never markdown). Search marks rebase onto the SAME
 *  per-part strings the search index segments on (monitorEventSearchText's
 *  parts), so ordinals agree end to end; a query spanning a part boundary
 *  counts server-side but has no client mark (the accepted mention-boundary
 *  exception class). */
export const MonitorEventView = memo(function MonitorEventView({ batch, searchQuery, activeMatchIdx }: {
  batch: MonitorEventBatch
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const t = useT('transcript')
  const title = monitorEventTitle(batch)
  const q = searchQuery?.trim()
  // Segment-local active ordinals, walked in the index's order (title
  // first — skipped when empty, exactly like the index's filter).
  const { titleActive, eventActive } = useMemo(() => {
    const counts = [title ? countMatches(title, q ?? '') : 0, ...batch.events.map((e) => countMatches(e, q ?? ''))]
    let titleActive: number | undefined
    const eventActive = new Map<number, number>()
    if (q && activeMatchIdx != null && activeMatchIdx >= 0) {
      let remaining = activeMatchIdx
      for (let i = 0; i < counts.length; i++) {
        if (remaining < counts[i]) {
          if (i === 0) titleActive = remaining
          else eventActive.set(i - 1, remaining)
          break
        }
        remaining -= counts[i]
      }
    }
    return { titleActive, eventActive }
  }, [title, batch.events, q, activeMatchIdx])
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!q) return
    const el = bodyRef.current?.querySelector('.search-hl-active')
    if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [q, activeMatchIdx])
  return (
    <ToolCard
      icon={<IconCircleDot size={14} />}
      title={
        <span className="monitor-event-title" aria-label={t('monitor.ariaTitle', { title: title || t('monitor.watch') })}>
          {q ? renderMatchMarks(title, q, { activeIdx: titleActive }) : title || t('monitor.title')}
        </span>
      }
      chips={batch.events.length > 1
        ? <span className="pill tool-chip">{t.plural('monitor.events', batch.events.length)}</span>
        : undefined}
      hideStatus
      copyValue={() => batch.events.join('\n')}
      copyLabel={t('monitor.copy')}
      className="tool-card-monitor-event"
    >
      <div className="monitor-event-body" ref={bodyRef} data-text-interaction-source="">
        {batch.events.map((event, i) => (
          <pre key={i} className="monitor-event-pre">
            {q ? renderMatchMarks(event, q, { activeIdx: eventActive.get(i) }) : event}
          </pre>
        ))}
      </div>
    </ToolCard>
  )
})
