// Shared primitives for tool_use card rendering.
//
// Three components live here because they're tightly coupled — every
// tool card uses the same tile + two-line heading + status-body layout, the
// same copy affordance, and the same status badge semantics. Putting them in
// separate files would just push the coupling into the import graph.
//
//   ToolCard       — the outer chrome (34px tile + two-line heading + actions)
//   ToolTile       — the 34px tinted glyph square shared by non-file tools
//   CopyButton     — always-visible copy icon in the card header (only its
//                    backdrop appears on hover)
//   ToolStatusBadge — running/success/error icon dot, also used standalone
//                     by some tool views

import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  IconAlertCircle,
  IconArrowDown,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconLoader,
} from './icons/ToolIcons'
import { AnimatedCollapse, AnimatedDetails } from './AnimatedCollapse'
import { HoverHint } from './HoverHint'
import { tweenGridTrack } from '../utils/grid-track-tween'
import { useToolResult, useResolvedToolStatus, useToolStatus } from '../hooks/usePlanStatus'
import { useEnterOnArrival } from '../hooks/useEnterOnArrival'
import { useRevealClass } from '../hooks/useRevealClass'
import { useReopenQuestion } from '../hooks/useReopenQuestion'
import { useCopy } from '../hooks/useCopy'
import type { ToolResultEntry, ToolStatus } from '../session-store/types'
import type { Block } from '../types'
import { truncate, stripAnsi } from '../utils/text'
import { toolResultBodyParts, toolResultTextRuns, type ToolResultImage } from '../../shared/tool-result-text'
import { useInWorkRunTool } from './message-list/work-run-tool-context'
import { countMatches } from '../../shared/search/match'
import { useImageContents } from '../hooks/useImageContent'
import { MsgImage } from './MsgImage'
import { AnsiText } from './AnsiText'
import { PreviewOpenButton } from './tool-views/shared'
import { useT } from '../i18n/useT'
import type { ResourceParams } from '../resources/tab-store'

// ---------------------------------------------------------------------------
// CopyButton
// ---------------------------------------------------------------------------

/** Copy-to-clipboard button for a ToolCard header. The icon is always
 *  visible; only its backdrop brightens on hover (see `.tool-copy-btn`
 *  for the sizing/hit-area details), so it sits next to status badges
 *  without competing for attention. Flips to a green check + "Copied!"
 *  tooltip for 2s after a successful copy.
 *
 *  Use `getValue` (a function) rather than passing the raw string when
 *  the value is large — the function is only called on click, so we
 *  avoid eagerly serialising whole diff bodies into clipboard-button
 *  props on every render. */
export function CopyButton({
  getValue,
  label,
  className = '',
  size = 14,
}: {
  getValue: () => string
  label?: string
  className?: string
  size?: number
}) {
  const t = useT('common')
  const { copied, copy } = useCopy()
  const displayLabel = label ?? t('action.copy')

  return (
    <HoverHint label={copied ? t('action.copiedConfirmation') : displayLabel} side="top">
      <button
        type="button"
        className={`icon-btn tool-copy-btn${copied ? ' copied' : ''} ${className}`.trim()}
        onClick={() => { void copy(getValue) }}
        aria-label={copied ? t('action.copied') : displayLabel}
      >
        {copied ? <IconCheck size={size} /> : <IconCopy size={size} />}
      </button>
    </HoverHint>
  )
}

// ---------------------------------------------------------------------------
// ToolStatusBadge
// ---------------------------------------------------------------------------

const STATUS_TITLE = {
  running: 'tool.status.running.title',
  success: 'tool.status.success.title',
  error: 'tool.status.error.title',
} as const

const STATUS_LABEL = {
  running: 'tool.status.running.label',
  success: 'tool.status.success.label',
  error: 'tool.status.error.label',
} as const

/** Presentational status dot for a concrete status — no context access.
 *  The caller has already resolved the value (ToolCard computes it for the
 *  background-button gate and passes it down), so rendering here must not
 *  re-subscribe to ToolStatusContext. Keeping this split makes the badge a
 *  leaf that only re-renders when its own status actually changes.
 *
 *  Icon-only everywhere: the running/done/failed WORD was dropped along
 *  with the `compact` escape hatch — a labeled capsule next to a row of
 *  icon ghosts was the shape drift, and the status family now has exactly
 *  one form (the 18px colored dot circle). The words survive as the
 *  HoverHint title and the aria-label. */
const ToolStatusBadgeResolved = memo(function ToolStatusBadgeResolved({
  status,
}: {
  status: ToolStatus
}) {
  const tStatus = useT('status')
  const Icon =
    status === 'success' ? IconCheck : status === 'error' ? IconAlertCircle : IconLoader
  const label = tStatus(STATUS_LABEL[status])
  return (
    <HoverHint label={tStatus(STATUS_TITLE[status])} side="top">
      {/* The slot is the LAYOUT box (26px, matching .icon-btn siblings so
          the cluster's uniform --gap-actions lands as uniform VISUAL
          spacing); the painted circle stays 18px inside it. */}
      <span className="tool-status-slot">
        <span
          className={`tool-status tool-status-${status}`}
          aria-live="polite"
          aria-label={tStatus('tool.status.aria', { status: label })}
        >
          <Icon size={12} />
        </span>
      </span>
    </HoverHint>
  )
})

/** Context-reading badge: resolves a tool_use id's status from
 *  ToolStatusContext. A dedicated leaf so the subscription stays inside a
 *  component that always calls `useToolStatus` (rules-of-hooks — no
 *  conditional hook calls in ToolStatusBadge). */
const ToolStatusBadgeFromCtx = memo(function ToolStatusBadgeFromCtx({
  toolUseId,
}: {
  toolUseId?: string
}) {
  const status = useToolStatus(toolUseId)
  return <ToolStatusBadgeResolved status={status} />
})

/** Inline status dot: spinner for running, ✓ for success, ✕ for error.
 *  Standalone helper that reads a tool's status from ToolStatusContext when
 *  only an id is given; pass `status` directly (e.g. cards that maintain
 *  their own lifecycle like Plan/Question) to render that fixed value
 *  without a context subscription. ToolCard itself renders
 *  ToolStatusBadgeResolved with its already-resolved status, so a card's
 *  badge never double-subscribes. */
export const ToolStatusBadge = memo(function ToolStatusBadge({
  toolUseId,
  status: explicitStatus,
}: {
  toolUseId?: string
  status?: ToolStatus
}) {
  if (explicitStatus != null) {
    return <ToolStatusBadgeResolved status={explicitStatus} />
  }
  return <ToolStatusBadgeFromCtx toolUseId={toolUseId} />
})

// ---------------------------------------------------------------------------
// BackgroundToolButton
// ---------------------------------------------------------------------------

/** The shared "background this task" button — rendered on a RUNNING generic
 *  tool card (right-aligned actions cluster) and on a synchronous subagent
 *  card (its metadata row's sibling). One component + one CSS class so the
 *  two surfaces can't drift apart. Icon-only by design: the exact twin of
 *  the copy button (same .icon-btn ghost, same 14px glyph, same hover
 *  triad) — the words live in the HoverHint and aria-label. No
 *  stopPropagation needed: neither the ToolCard header nor any ancestor up
 *  to the document root carries a click handler. */
export function BackgroundToolButton({
  onClick,
  title,
  ariaLabel,
}: {
  onClick: () => void
  title: string
  ariaLabel: string
}) {
  return (
    <HoverHint label={title} side="top">
      <button
        type="button"
        className="icon-btn tool-card-bg-btn"
        onClick={onClick}
        aria-label={ariaLabel}
      >
        <IconArrowDown size={14} />
      </button>
    </HoverHint>
  )
}

// ---------------------------------------------------------------------------
// ToolResultBody / ToolResultDetails
// ---------------------------------------------------------------------------

/** Shared result body: the rendered text/image runs (`.tool-input`) for a
 *  tool_result payload, with search highlighting. Consumed by the bare
 *  ToolResultDetails fold (orphan results) and by ToolResultSection's
 *  summary-less card-owned fold. Memoised so search-query keystrokes (which
 *  re-render the whole transcript) don't rebuild large pre-formatted bodies. */
const ToolResultBody = memo(function ToolResultBody({
  content,
  searchQuery,
  activeMatchIdx,
}: {
  content: unknown
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const t = useT('transcript')
  // One shared derivation (shared/tool-result-text) is the single writer of the
  // rendered runs; the server search segments and client match walks consume
  // the same view, so counts and marks always agree.
  const parts = toolResultBodyParts(content)
  const q = searchQuery?.trim()
  const hasSearch = Boolean(q)
  const bodyRef = useRef<HTMLDivElement>(null)

  // Rebase the result-global active match index into per-run coordinates: each
  // text run owns countMatches(run, q) matches, image runs own none. The run
  // containing the active hit gets its part-local index; every other run gets
  // undefined (default highlight colour).
  const partActive = parts.map(() => undefined as number | undefined)
  if (q && activeMatchIdx != null && activeMatchIdx >= 0) {
    let remaining = activeMatchIdx
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (part.kind !== 'text') continue
      const n = countMatches(part.text, q)
      if (n === 0) continue
      if (remaining < n) { partActive[i] = remaining; break }
      remaining -= n
    }
  }

  // When navigating search results, scroll the active <mark> into view
  // inside this (potentially scrollable) tool-result container.
  useEffect(() => {
    if (!hasSearch) return
    const el = bodyRef.current
    if (!el) return
    const active = el.querySelector('.search-hl-active')
    if (active) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  })

  return (
    <div className="tool-input" ref={bodyRef} data-text-interaction-source="">
      {parts.map((part, i) => {
        if (part.kind === 'text') {
          return (
            <AnsiText
              key={i}
              text={part.text}
              searchQuery={searchQuery}
              activeMatchIdx={partActive[i]}
            />
          )
        }
        // The WHOLE image run is one navigable viewer group, shared by every
        // MsgImage in the row (click image N → viewer opens at N with ←/→).
        return <ToolResultImageRun key={`imgs-${i}`} images={part.images} alt={t('tool.resultImageAlt')} />
      })}
    </div>
  )
})

/** Memoised <details> rendering of a tool_result payload: a one-line preview
 *  in the summary, the (truncated) full body when expanded.
 *
 *  Rendered standalone by the orphan-fallback bubble in MessageList (a
 *  tool_result whose tool_use_id never matched a seeded card), and by the
 *  shared ToolResultSection in its legacy mode (Edit/Write/Workflow results).
 *  ToolCard's merged result drops the summary and drives ToolResultSection's
 *  `open` prop from the whole card instead. */
export const ToolResultDetails = memo(function ToolResultDetails({
  content,
  className = '',
  searchQuery,
  activeMatchIdx,
}: {
  content: unknown
  className?: string
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const preview = toolResultPreview(content)
  const hasSearch = Boolean(searchQuery?.trim())

  return (
    <AnimatedDetails
      className={`tool-result-details ${className}`.trim()}
      summaryClassName="tool-result-summary"
      summary={preview}
      open={hasSearch ? true : undefined}
    >
      <ToolResultBody content={content} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
    </AnimatedDetails>
  )
})

/** One tool-result image run: legacy data URLs render synchronously, durable
 *  refs resolve through the content route, and every ready image shares one
 *  Lightbox group in source order. */
function ToolResultImageRun({ images, alt }: { images: readonly ToolResultImage[]; alt: string }) {
  const t = useT('transcript')
  const refs = images.flatMap((image) => (image.kind === 'ref' ? [image.ref] : []))
  const resolved = useImageContents(refs)
  let refCursor = 0
  const entries = images.map((image) => {
    if (image.kind === 'src') return { kind: 'src' as const, src: image.src }
    const state = resolved[refCursor++]
    return { kind: 'ref' as const, ref: image.ref, ...state }
  })
  const readySrcs = entries.flatMap((entry) => entry.kind === 'src' ? [entry.src] : entry.url !== null ? [entry.url] : [])
  const group = readySrcs.map((src) => ({ src }))
  let imageIndex = 0
  return (
    <div className="tool-result-images">
      {entries.map((entry, i) => {
        if (entry.kind === 'src') {
          return <MsgImage key={i} src={entry.src} alt={alt} decoding="async" group={group} index={imageIndex++} />
        }
        if (entry.failed) return <div key={i} className="tool-input">{t('msg.imageUnavailable')}</div>
        if (entry.url === null) {
          return (
            <div
              key={i}
              className="msg-image-loading"
              role="img"
              aria-label={t('msg.imageLoading')}
              style={{ aspectRatio: `${entry.ref.width} / ${entry.ref.height}`, width: `min(100%, 600px, ${entry.ref.width}px)` }}
            />
          )
        }
        return <MsgImage key={i} src={entry.url} alt={alt} decoding="async" group={group} index={imageIndex++} />
      })}
    </div>
  )
}

/** One-line preview for the collapsed <summary>.
 *  Keeps the transcript scannable when many tool results are present. */
function toolResultPreview(content: unknown): string {
  if (typeof content === 'string') {
    const line = stripAnsi(content).split('\n')[0] ?? content
    return line ? truncate(line, 120) : '(empty)'
  }
  const blocks = Array.isArray(content) ? (content as Block[]) : []
  if (blocks.length === 0) return '(empty)'
  const first = blocks[0]
  if (first == null) return '(empty)'
  if (first.type === 'text' && typeof first.text === 'string') {
    const line = stripAnsi(first.text).split('\n')[0] ?? first.text
    return line ? truncate(line, 120) : '(empty result)'
  }
  return `[${first.type}]`
}

// ---------------------------------------------------------------------------
// ToolTile
// ---------------------------------------------------------------------------

export type ToolTileTone = 'accent' | 'ok' | 'warn' | 'neutral'

/** 34px tinted glyph square shared by every non-file card's heading. Mirrors
 *  FileGlyph's card-face tile (same box / radius / hue-over-transparent
 *  colour pattern) so file cards and tool cards read as one family. */
export function ToolTile({
  tone = 'neutral',
  className = '',
  children,
}: {
  tone?: ToolTileTone
  className?: string
  children: ReactNode
}) {
  return (
    <span className={`tool-tile tool-tile-${tone} ${className}`.trim()} aria-hidden>
      {children}
    </span>
  )
}

// ---------------------------------------------------------------------------
// ToolCard
// ---------------------------------------------------------------------------

/** Outer chrome shared by every tool_use card.
 *
 *  Layout (the Edit card's compact file-card anatomy, applied to all cards):
 *    ┌────────────────────────────────────────────────────────────┐
 *    │ [tile] title                           [status] [copy] [eye]│
 *    │        subtitle                                             │
 *    ├────────────────────────────────────────────────────────────┤
 *    │  body…                                                      │
 *    └────────────────────────────────────────────────────────────┘
 *
 *  `icon` must already be a card-face glyph: a `<ToolTile>` wrapping the
 *  tool's line icon, or a `<FileGlyph path={…} />` for file tools.
 *
 *  When a merged tool_result is present, the card toggles its summary-less
 *  result section on click/Enter/Space (interactive children, the actions
 *  cluster, and active text selections opt out); search force-opens it.
 *
 *  The card is a plain div; Plan/Question/Subagent/Workflow bring their own
 *  interactive wrappers because they also carry their own lifecycles.
 *
 *  The `copyValue` getter (when provided) places a copy button at the
 *  far right of the header. Status badge sits to its left.
 *
 *  When you don't have a tool_use id (e.g. for cards that own their
 *  status), pass `hideStatus` to drop the badge entirely.
 *
 *  `onBackground` (when provided AND the card is still running) renders a
 *  "background this task" action in the header — the precise, per-card
 *  replacement for the removed Composer morph: the card knows its own
 *  tool_use id, so the click targets exactly this task instead of every
 *  foreground task (which is what Alt+B does). The button disappears on
 *  its own once the tool_result lands — backgrounding includes a result. */
/** Interactive descendants inside a clickable card surface own their clicks
 *  (buttons, links, form controls, nested button roles, card actions). */
const CARD_CLICK_GUARD =
  'button, a, input, select, textarea, summary, label, [role="button"], [contenteditable="true"], .tool-card-actions'

/** True when a click on a card surface landed on a nested interactive child
 *  rather than the surface itself. A `role="button"` surface matches its own
 *  selector, so the surface element itself is never the guard hit. */
function isNestedCardInteraction(target: EventTarget | null, currentTarget: EventTarget): boolean {
  if (!(target instanceof Element) || target === currentTarget) return false
  const hit = target.closest(CARD_CLICK_GUARD)
  return hit !== null && hit !== currentTarget
}

export const ToolCard = memo(function ToolCard({
  icon,
  title,
  subtitle,
  heading,
  toolUseId,
  status,
  hideStatus = false,
  copyValue,
  copyLabel,
  shellCommand,
  onBackground,
  actions,
  preview,
  headerToggle,
  className = '',
  children,
  searchQuery,
  activeMatchIdx,
}: {
  icon: ReactNode
  title?: ReactNode
  /** Muted second line under the title — chips / meta collapse into this
   *  plain text line (the Edit card's ±stat subtitle slot). */
  subtitle?: ReactNode
  /** Full custom two-line heading block (overrides title/subtitle) — used by
   *  file-path cards whose title block keeps the click-to-copy affordance. */
  heading?: ReactNode
  /** When set, ToolStatusBadge reads from context for live updates. */
  toolUseId?: string
  /** Override status (used by Plan/Question which carry their own). */
  status?: ToolStatus
  hideStatus?: boolean
  copyValue?: () => string
  copyLabel?: string
  /** Full shell command. Inside a Work Run timeline an expanded card appends
   *  the command block above its result. */
  shellCommand?: string
  /** Background exactly this tool call (Ctrl+B semantics, per-tool). Only
   *  offered while the card is running — a settled tool has nothing to
   *  detach. Views pass it only for backgroundable tools (Bash/PowerShell). */
  onBackground?: () => void
  /** Extra header actions, rendered in the right-aligned cluster between
   *  the background button and copy. Callers compose the ghost button
   *  bases themselves; the slot only places them. */
  actions?: ReactNode
  /** File the card touches — renders the open-in-preview eye at the tail of
   *  the right-aligned actions cluster (the card-button unification moved
   *  it out of the title; every card action rides the right edge). The
   *  button self-gates on a live resource-link context, so consumers pass it
   *  whenever a path exists, dormant or not. */
  preview?: { path: string; params?: ResourceParams }
  /** Turn the header row into a disclosure toggle for a synthetic card with
   *  no tool result (the Team batch card): the header carries button
   *  semantics (Enter/Space, aria-expanded, aria-controls) and a trailing
   *  chevron that rotates with `expanded`. Only for synthetic cards with no
   *  header actions — interactive controls must not nest inside a button
   *  role; clicks on nested controls are guarded regardless. */
  headerToggle?: { expanded: boolean; onToggle: () => void; controls?: string }
  className?: string
  children?: ReactNode
  /** Current search query — passed to inline tool result for highlighting. */
  searchQuery?: string
  /** Index of the active search match within this card's tool result.
   *  Passed through to AnsiText so the Nth <mark> gets `search-hl-active`. */
  activeMatchIdx?: number
}) {
  // The originating tool_result (when it has landed) is rendered inline at
  // the bottom of this card. `useToolResult` returns undefined while the
  // result is still pending or for tools that own their result rendering
  // (Plan/Question/Subagent never reach ToolCard anyway).
  const t = useT('transcript')
  const inWorkRun = useInWorkRunTool()
  const result = useToolResult(toolUseId)
  // Arms a one-shot entrance animation on the merged result section when the
  // result genuinely lands (never on scroll-back remounts — see the hook).
  const resultEntering = useEnterOnArrival(result)
  // Resolved lifecycle status for the background-button gate — the same
  // resolver the badge below uses, so the two can never disagree.
  const resolvedStatus = useResolvedToolStatus(toolUseId, status)
  const showBackground = onBackground != null && resolvedStatus === 'running'
  const hasActions = showBackground || !hideStatus || copyValue != null || preview != null || actions != null
  // When this tool's pending permission dialog has been minimized, surface a
  // "Review permission" chip so the user can re-open it. Mirrors the inline
  // reopen button PlanCard/QuestionCard render when minimized.
  const { minimizedPermissionToolUseIds, onReopenPermission } = useReopenQuestion()
  const isPermMinimized = !!toolUseId && minimizedPermissionToolUseIds.has(toolUseId)
  // The merged result is folded away until the user clicks the card (the
  // summary row is gone — the whole card is the toggle). Search still
  // force-opens it so highlighted hits stay reachable.
  const [resultOpen, setResultOpen] = useState(false)
  const searchActive = Boolean(searchQuery?.trim())
  const resultExpanded = resultOpen || searchActive
  const toggleResult = () => {
    if (!result || searchActive) return
    setResultOpen((open) => !open)
  }
  const handleCardClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!result || isNestedCardInteraction(event.target, event.currentTarget)) return
    const selection = window.getSelection?.()
    if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return
    toggleResult()
  }
  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!result || searchActive || event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    setResultOpen((open) => !open)
  }
  const handleHeaderClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!headerToggle || isNestedCardInteraction(event.target, event.currentTarget)) return
    headerToggle.onToggle()
  }
  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!headerToggle || event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    headerToggle.onToggle()
  }
  // Work Run shell detail: keep the card's normal header row and expand the
  // full command + result block downward from it (nothing above is replaced).
  const shellExpanded = inWorkRun && shellCommand != null && result != null && resultExpanded
  const shellOutputCopy = shellExpanded && result != null ? toolResultTextRuns(result.content).join('\n\n') : ''
  return (
    <div
      className={`file-card tool-card${result ? ' tool-card-expandable' : ''}${shellExpanded && result?.isError ? ' tool-card-shell-error' : ''} ${className}`.trim()}
      onClick={result ? handleCardClick : undefined}
      onKeyDown={result ? handleCardKeyDown : undefined}
      tabIndex={result ? 0 : undefined}
      aria-expanded={result ? resultExpanded : undefined}
    >
      <div
        className={`tool-card-header${headerToggle ? ' tool-card-header-toggle' : ''}`}
        data-text-interaction-exclude=""
        role={headerToggle ? 'button' : undefined}
        tabIndex={headerToggle ? 0 : undefined}
        aria-expanded={headerToggle?.expanded}
        aria-controls={headerToggle?.controls}
        onClick={headerToggle ? handleHeaderClick : undefined}
        onKeyDown={headerToggle ? handleHeaderKeyDown : undefined}
      >
        <span className="tool-card-icon" aria-hidden>
          {icon}
        </span>
        {heading ?? (
          <span className="file-card-text">
            {title != null && <span className="tool-card-title file-card-name">{title}</span>}
            {subtitle != null && <span className="tool-card-subtitle file-card-sub">{subtitle}</span>}
          </span>
        )}
        {/* Right-aligned cluster: the STATE badge leads (it continues the
            title/chips metadata), then every ACTION in one undisturbed group —
            reopen, background, copy, preview eye. The pre-unification order
            had the badge wedged between buttons, splitting the action zone. */}
        {(hasActions || isPermMinimized) && (
          <span className="tool-card-actions">
            {!hideStatus && <ToolStatusBadgeResolved status={resolvedStatus} />}
            {isPermMinimized && toolUseId && (
              <button
                type="button"
                className="tool-card-perm-reopen"
                onClick={() => onReopenPermission(toolUseId)}
              >
                {t('tool.reviewPermission')}
              </button>
            )}
            {showBackground && (
              <BackgroundToolButton
                onClick={onBackground}
                title={t('tool.backgroundHint')}
                ariaLabel={t('tool.backgroundAria')}
              />
            )}
            {actions}
            {/* Work Run timeline rows drop the header-row copy button; the
                expanded result blocks own copy. */}
            {copyValue && !inWorkRun && (
              <CopyButton getValue={copyValue} label={copyLabel} />
            )}
            {preview && <PreviewOpenButton path={preview.path} params={preview.params} />}
          </span>
        )}
        {/* The disclosure chevron sits outside .tool-card-actions so a click
            on it counts as a header click (the actions cluster is guarded). */}
        {headerToggle && (
          <span className="tool-card-toggle-chev" aria-hidden="true">
            <IconChevronDown size={16} />
          </span>
        )}
      </div>
      {inWorkRun && shellCommand != null && result != null ? (
        <AnimatedCollapse open={resultExpanded} unmountOnExit={false} animateResize>
          <div className="shell-detail">
            <div className="shell-detail-block shell-detail-command-block">
              <div className="shell-detail-copy">
                <CopyButton getValue={() => shellCommand} label={copyLabel ?? t('copy.command')} size={14} />
              </div>
              <pre className="shell-detail-command">{shellCommand}</pre>
            </div>
            <div className="shell-detail-block shell-detail-result">
              <div className="shell-detail-copy">
                <CopyButton getValue={() => shellOutputCopy} label={t('copy.output')} size={14} />
              </div>
              <ToolResultBody content={result.content} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
            </div>
          </div>
        </AnimatedCollapse>
      ) : (
        <>
          {children != null && children !== false && <div className="tool-card-body">{children}</div>}
          {result && (
            <ToolResultSection
              result={result}
              entering={resultEntering}
              searchQuery={searchQuery}
              activeMatchIdx={activeMatchIdx}
              open={resultExpanded}
            />
          )}
        </>
      )}
    </div>
  )
})

/** Inline result section at the bottom of a merged tool card — shared by
 *  ToolCard, Edit/Write cards and WorkflowCard so the entrance animation and
 *  error tint can't drift apart across the surfaces.
 *
 *  Two fold shapes:
 *   - `open` supplied (ToolCard): summary-less body, shown only while open
 *     (the owning card toggles it; search force-opens). The animated
 *     collapse carries the divider + padding so a closed result contributes
 *     zero height.
 *   - `open` omitted (Edit/Write/Workflow): the self-contained
 *     `<details>` fold with a one-line preview summary, unchanged.
 *
 *  `entering` (from useEnterOnArrival) arms a one-shot fade/rise/expand. The
 *  class lifecycle — latch across the re-render that lands in the same frame
 *  the status badge flips, `animationend` strip, reduced-motion fallback —
 *  is the shared useRevealClass latch. */
export const ToolResultSection = memo(function ToolResultSection({
  result,
  entering = false,
  searchQuery,
  activeMatchIdx,
  open,
}: {
  result: ToolResultEntry
  entering?: boolean
  searchQuery?: string
  activeMatchIdx?: number
  /** When provided, renders the summary-less card-owned fold at this state. */
  open?: boolean
}) {
  const t = useT('transcript')
  const inWorkRun = useInWorkRunTool()
  const { revealing, handleAnimationEnd } = useRevealClass(entering, 'item-enter')
  const wrapperRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const cardOwned = open !== undefined
  const expanded = cardOwned ? Boolean(open) || Boolean(searchQuery?.trim()) : undefined
  const outputCopy = inWorkRun && cardOwned ? toolResultTextRuns(result.content).join('\n\n') : ''

  // The reveal's height is driven from rAF in whole CSS px: a fractional
  // `grid-template-rows` tween re-phases every glyph below the section each
  // frame (the reported shimmer when expanding a tool result inside a card).
  // `entering` still supplies the class's opacity/rise beat.
  useLayoutEffect(() => {
    if (!revealing) return
    const el = wrapperRef.current
    const inner = innerRef.current
    if (!el || !inner) return
    // Cancel on unmount: a card recycled mid-reveal must not keep an inline track.
    return tweenGridTrack(el, inner)
  }, [revealing])

  return (
    <div
      ref={wrapperRef}
      className={`tool-card-result${result.isError ? ' tool-card-result-error' : ''}${cardOwned ? ' tool-card-result-inline' : ''}${revealing ? ' tool-card-result-enter' : ''}`}
      onAnimationEnd={handleAnimationEnd}
    >
      <div className="tool-card-result-inner" ref={innerRef}>
        {cardOwned ? (
          <AnimatedCollapse open={expanded!} unmountOnExit={false}>
            <div className="tool-card-result-body">
              {outputCopy !== '' && (
                <div className="tool-result-copy">
                  <CopyButton getValue={() => outputCopy} label={t('copy.output')} size={14} />
                </div>
              )}
              <ToolResultBody content={result.content} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
            </div>
          </AnimatedCollapse>
        ) : (
          <ToolResultDetails content={result.content} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
        )}
      </div>
    </div>
  )
})
