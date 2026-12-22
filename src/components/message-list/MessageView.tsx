// The frame dispatcher (L4).
//
// Takes one transcript row's message and decides which renderer it gets: the
// user/assistant bubble branches, or one of the system-frame cards in
// ./views/frame-views. Kept in lockstep with `willRenderEmpty` in
// ./rendering — anything this returns null for must be dropped from the row
// model too, or the transcript grows blank gaps.
//
// Split out of MessageList so the container is readable; no logic changed.

import { memo, useMemo } from 'react'
import { Markdown } from '../Markdown'
import { Disclosure } from '../ui/FormControls'
import type { SdkMessage } from '../../types'
import { formatFullTimestamp } from '../../utils/format'
import { formatApiErrorForDisplay } from '../../utils/format-error'
import { toolResultTextRuns } from '../../../shared/tool-result-text.js'
import { countMatches, extractPlainText, extractMessagePlainText, extractToolUseDiffText } from '../../search'
import { getBlocks, isHumanUserMessage, userMessageOriginKind } from '../../session-store/normalize'
import { automationTurnOrigin, parseMonitorEventBatch, teamMessageOrigin } from '../../../shared/user-frames.js'
import {
  formatTeamDeliveryBlockText,
  parseTeamDeliveryBatch,
  splitTeamMessagePrefix,
  splitTeamNoticePrefix,
  teamDeliveryBlockPrefix,
} from '../../../shared/team.js'
import { BlockView, ToolResultBlock } from './blocks'
import { ToolCard, ToolTile } from '../ToolCard'
import { IconMessageCircle } from '../icons/ToolIcons'
import { DraftTextBody } from './draft-body'
import type { LiveScope } from '../../session-store/types'
import { ThinkingBody } from './thinking-body'
import { TurnChangesCard } from './TurnChangesCard'
import { useResultConsumed } from './result-consumed-context'
import { blockRendersContent, willRenderEmpty } from './rendering'
import { extractMentionContext, splitUserContentSegments } from '../../utils/file-blocks'
import { quoteTextOf } from '../../utils/quote-text'
import { QuotePreview } from '../QuotePreview'
import { UserFileAttachments } from './UserFileAttachments'
import { UserMentionChip } from './UserMentionChip'
import { UserSessionChip } from './UserSessionChip'
import { MentionContextCard } from './MentionContextCard'
import { MentionCardRow, type MentionRef } from './MentionCardRow'
import { UserProseRun, type ProseRunItem } from './UserProseRun'
import { HoverHint } from '../HoverHint'
import { FoldableBody } from './FoldableBody'
import { userBodyFoldKey } from './fold-key'
import {
  BashMessage,
  RecapCard,
  InformationalView,
  LocalCommandOutputView,
  MemoryRecallView,
  ModelRefusalFallbackView,
  ModelRefusalNoFallbackView,
  MonitorEventView,
  PermissionDeniedView,
  PluginInstallView,
  RateLimitView,
  ToolUseSummaryView,
} from './views/frame-views'
import { ContextUsageReportCard, UsageReportCard } from './views/structured-reports'
import { TurnTailRow } from './TurnTailRow'
import { TurnDeliveriesCard } from './TurnDeliveriesCard'
import { TurnMaxTokensNotice } from './TurnMaxTokensNotice'
import { StatusRow } from './StatusRow'
import { useT } from '../../i18n/useT'
import type { ForkAnchor } from './fork-anchor'

export const MessageView = memo(function MessageView({
  msg,
  isCompactSummary,
  compactBoundary,
  searchQuery,
  activeMatchInItem,
  activeResultIdxByBlock,
  sending,
  deliveryStatus,
  turnAnchors,
  copyTextForTurn,
  onForkTurn,
  onRewindTurn,
  isRewindable,
  onDiscardTurn,
  isDiscardable,
  resolveForkAnchor,
  sessionId,
  liveStoreId,
  liveScope,
  onSwitchModel,
  onAbortBash,
  foldExpanded,
  foldSearchHit,
  onToggleFold,
  // `consumedKey` is deliberately NOT destructured: it is a pure memo signal
  // (memo compares the props object, so an undeclared binding is enough) and
  // the body must not read it. See its doc below.
}: {
  msg: SdkMessage
  isCompactSummary?: boolean
  /** The compact_boundary frame whose metadata the fused recap card shows
   *  (row model pairs it with this summary frame). */
  compactBoundary?: SdkMessage
  searchQuery?: string
  /** Local match index inside this message —when set, the Markdown
   *  renderer marks the Nth `<mark>` as the active navigation target.
   *  Caller computes the index per-message and passes `undefined` (or
   *  -1) for messages that aren't the user's current focus. For
   *  multi-block assistant messages we walk the blocks here and rebase
   *  the index into per-block coordinates so each Markdown only sees
   *  the local sub-index. */
  activeMatchInItem?: number
  /** Per-block result-global active-match indices for an assistant row's
   *  consumed tool results (one entry per content block; only the owning
   *  tool_use block's entry is a number). Computed by MessageList — which owns
   *  the toolResults map — via `assistantResultIdxByBlock`, so this component
   *  never subscribes to that map (see result-consumed-identity). Undefined for
   *  every non-active row and for user frames; the assistant branch then lights
   *  no result mark. The user-frame orphan-bubble walk uses the scalar
   *  `toolResultActiveMatchIdx` below instead. */
  activeResultIdxByBlock?: readonly (number | undefined)[]
  /** Pre-ack optimistic state of a top-level user turn: dims the card (the
   *  `msg-sending` root class) and drives the pending bash card's spinner.
   *  Only meaningful for type='user' messages — propagated from the
   *  TranscriptItem's optimistic-placeholder flag. */
  sending?: boolean
  /** Queue-delivery state of a top-level user turn. 'queued' dims the card
   *  (the `msg-queued` root class — the SDK is busy and hasn't read this turn
   *  yet). The other states ('consumed'/'injecting'/'injected') stay durable
   *  in the data model but no longer render a header chip. Mutually exclusive
   *  with `sending` in practice (sending is the pre-ack optimistic state,
   *  deliveryStatus is post-ack). */
  deliveryStatus?: 'queued' | 'consumed' | 'injecting' | 'injected'
  /** Result rows only: the turn's rewind/fork/copy anchors from the row model
   *  (transcript-rows' backward scan). Absent → the tail row hides its
   *  anchor-dependent actions. */
  turnAnchors?: { userUuid: string | null; assistantUuid: string | null }
  /** Turn-tail action callbacks (forwarded to TurnTailRow on result rows). */
  copyTextForTurn?: (assistantUuid: string) => string | null
  onForkTurn?: (assistantUuid: string) => void
  onRewindTurn?: (userUuid: string) => void
  isRewindable?: (userUuid: string) => boolean
  onDiscardTurn?: (assistantUuid: string) => void
  isDiscardable?: (assistantUuid: string) => boolean
  resolveForkAnchor?: (resultMsg: SdkMessage, turnAssistantUuid: string | null) => ForkAnchor
  /** Owning session id (context for child cards / turn-tail actions). */
  sessionId?: string
  /** Store + scope for the live draft branch (isDraft messages): the body
   *  leaves read `draft` / `thinkingDraft` from this explicit live scope. */
  liveStoreId?: string
  liveScope?: LiveScope
  /** Called when the user clicks "Switch model" on a model_not_found
   *  error message. Forwarded from MessageList's onSwitchModel prop. */
  onSwitchModel?: () => void
  /** Force-stop the current in-flight `!`/`!!` command. Forwarded to the
   *  pending bash card's "stop" button. */
  onAbortBash?: () => void
  /** Whether THIS row's body is currently expanded. Lifted state: MessageList
   *  keys its Set by userBodyFoldKey(msg) — content-derived, so it survives
   *  Virtuoso unmounts AND the optimistic→ack row re-key (ackUserMessage
   *  swaps pendingId for the server uuid; a row-id key would miss and snap
   *  the body shut mid-send). Required — MessageList is the only caller. */
  foldExpanded: boolean
  /** Whether the independent message search segments hit this message.
   *  Forces the body fully open with no toggle so a navigated-to Markdown
   *  mark or attachment chip can never hide under the fold clamp. */
  foldSearchHit: boolean
  /** Toggle this row's body expansion. Stable callback from MessageList;
   *  receives userBodyFoldKey(msg). Required — see foldExpanded. */
  onToggleFold: (foldKey: string) => void
  /** `toolResultConsumedKey(msg, isResultConsumed)` — a stable-by-value string
   *  that flips exactly when one of this message's `tool_result` blocks changes
   *  consumed-state. It is the ONLY thing that makes this component's `memo`
   *  re-render for that change: the predicate itself is shared over an
   *  identity-stable context value (so a source-Map change doesn't churn every
   *  mounted row), which means a row that stays mounted across a predicate flip
   *  would otherwise keep drawing a bubble that was just merged into its card.
   *  See `willRenderEmpty`'s `&& !userContent` clause — a frame carrying user
   *  text beside its tool_results is deliberately kept on screen, so that
   *  row's filter output genuinely has to change without the row going away. */
  consumedKey: string
}) {
  const t = useT('transcript')
  const type = msg.type

  // Memoise the block list so the child `BlockView` / `ToolResultBlock`
  // memos actually hit. `getBlocks(msg)` returns a *fresh* array (and
  // fresh inner object) every call when `msg.message.content` is a
  // string — the common case for plain text messages. Without this
  // memo, every keystroke in the search box rebuilds every block of
  // every message, even though the underlying message hasn't changed.
  // Stable `msg` reference (the store hands us immutable items) —  // stable `blocks` —stable `block` props —memos hit.
  const blocks = useMemo(() => getBlocks(msg), [msg])

  // Active-match plumbing for multi-block assistant messages.
  // Each text block AND each tool_use diff runs its OWN highlighter, so we
  // rebase the message-local match index into per-block coordinates: figure
  // out how many matches each block contributes (text via extractPlainText,
  // tool_use diff via extractToolUseDiffText) and pass the correct sub-index
  // to the one containing the active hit. Other blocks get `undefined` so
  // their <mark>s render at the default colour. We compute per-block counts
  // on the same view the highlighter uses, so the sums line up with what the
  // user can actually navigate to. tool_result blocks are handled separately
  // by `toolResultActiveMatchIdx` below (they only appear in user frames,
  // which never carry tool_use, so the two walks don't overlap).
  // NOTE: this hook MUST stay at the top level (before any conditional
  // `return`), even though only the assistant branch consumes it —  // calling it inside `if (type === 'assistant')` changes the hook
  // count between renders of different message types (React error #310).
  const blockActiveIdx = useMemo(() => {
    const out: Array<number | undefined> = blocks.map(() => undefined)
    const q = searchQuery?.trim()
    if (!q || activeMatchInItem == null || activeMatchInItem < 0) return out
    let remaining = activeMatchInItem
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      let n = 0
      if (b.type === 'text' && typeof b.text === 'string') {
        n = countMatches(extractPlainText(b.text), q)
      } else if (b.type === 'tool_use') {
        n = countMatches(extractToolUseDiffText(b.input, b.name), q)
      }
      if (n === 0) continue
      if (remaining < n) {
        out[i] = remaining
        break
      }
      remaining -= n
    }
    return out
  }, [blocks, searchQuery, activeMatchInItem])

  // Compute the active match index for tool_result content in USER frames (the
  // orphan bubbles). After text-block matches are consumed, any remaining
  // matches live in tool_result content. Assistant consumed results are routed
  // per block via the `activeResultIdxByBlock` prop instead (MessageList computes
  // it from the toolResults map, which this component must not subscribe to).
  const toolResultActiveMatchIdx = useMemo(() => {
    const q = searchQuery?.trim()
    if (!q || activeMatchInItem == null || activeMatchInItem < 0) return undefined
    // Subtract text-block matches first.
    let remaining = activeMatchInItem
    for (const b of blocks) {
      if (b.type !== 'text' || typeof b.text !== 'string') continue
      remaining -= countMatches(extractPlainText(b.text), q)
      if (remaining < 0) return undefined // active match is in a text block
    }
    // Walk tool_result blocks to find which one contains the active match.
    // Count over the SAME raw runs the renderer uses (shared/tool-result-text),
    // so the block-local index handed to ToolResultDetails rebases cleanly onto
    // its per-run marks. Image runs and internal file blocks contribute none.
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue
      const rc = (b as { content?: unknown }).content
      let n = 0
      for (const run of toolResultTextRuns(rc)) n += countMatches(run, q)
      if (n === 0) continue
      if (remaining < n) return remaining
      remaining -= n
    }
    return undefined
  }, [blocks, searchQuery, activeMatchInItem])

  // The result-consumed predicate, read from context. Read unconditionally per
  // rules-of-hooks even though only the user branch uses it.
  //
  // NOTE: this is NOT the same function instance `buildTranscriptRows` /
  // `willRenderEmpty` are called with. The context value is an identity-stable
  // wrapper (MessageList's `resultConsumedCtx`) delegating to the newest
  // predicate, while the item filter gets the changing `isResultConsumed` whose
  // identity is what rebuilds the row model. Two functions over one ref — see
  // result-consumed-context.ts before "simplifying" them back into one.
  const isResultConsumed = useResultConsumed()

  if (type === 'user') {
    // The server prepends a `[mention-context …]` snapshot for session
    // references. Strip it from the prose and surface it as a collapsed card:
    // the bubble must show what the human typed, not another session's log.
    const mentionCtx = extractMentionContext(blocks)
    const userSegments = splitUserContentSegments(mentionCtx.blocks)
    // Mention and quote text stay part of the flat text view: the compact-summary,
    // bash-detection and synthetic-frame branches below render plain text, and
    // a mention is plain `@path` text / a quote plain `> …` markdown to the
    // model. Only the real-user segment renderer chipifies them.
    const userContent = userSegments
      .filter((segment) =>
        segment.type === 'text' ||
        segment.type === 'mention' ||
        segment.type === 'session' ||
        segment.type === 'quote')
      .map((segment) => segment.text)
      .join('') || null
    const userTextActive = new Map<number, number>()
    const userFileActive = new Set<number>()
    const userMentionActive = new Set<number>()
    // A mention counts on its serialized token (`@src/a.ts`), the same text the
    // chip highlights. The server index keeps mention text inside the prose
    // segment, so a query wholly inside a mention or the surrounding text agrees
    // end to end; a query SPANNING a mention boundary counts server-side but has
    // no client mark (the same accepted exception class as searchable LaTeX).
    const userQuery = searchQuery?.trim()
    if (userQuery && activeMatchInItem != null && activeMatchInItem >= 0) {
      let remaining = activeMatchInItem
      for (let i = 0; i < userSegments.length; i++) {
        const segment = userSegments[i]
        const count = segment.type === 'text'
          ? countMatches(extractPlainText(segment.text), userQuery)
          : segment.type === 'file'
            ? countMatches(segment.file.name, userQuery)
            : segment.type === 'mention'
              ? countMatches(segment.text, userQuery)
              : segment.type === 'session'
                // Count the serialized token, not the `@label` the chip shows:
                // the server index holds the token inside the prose segment, so
                // ordinals agree; the chip draws no mark (same accepted
                // exception class as a quote chip).
                ? countMatches(segment.text, userQuery)
                : segment.type === 'quote'
                // Count the decoded excerpt — the visible chip text, and what
                // the server's markdown index extracts from a blockquote. The
                // inert chip draws no search mark (an accepted exception class
                // like searchable LaTeX); the ordinal still advances past it.
                ? countMatches(quoteTextOf(segment.text), userQuery)
                : 0
        if (remaining < count) {
          if (segment.type === 'text') userTextActive.set(i, remaining)
          else if (segment.type === 'file') userFileActive.add(i)
          else if (segment.type === 'mention') userMentionActive.add(i)
          break
        }
        remaining -= count
      }
    }
    const occurrenceKey = (id: string, index: number) => `${id}:${index}`
    const renderUserSegment = (segment: (typeof userSegments)[number], index: number, bash = false) => {
      if (segment.type === 'file') {
        return (
          <UserFileAttachments
            key={occurrenceKey(segment.file.id, index)}
            file={segment.file}
            occurrenceKey={occurrenceKey(segment.file.id, index)}
            searchQuery={searchQuery}
            active={userFileActive.has(index)}
          />
        )
      }
      if (segment.type === 'image') {
        return <div key={`img-${index}`} className="msg-image-row"><BlockView block={segment.block} /></div>
      }
      if (segment.type === 'mention') {
        return (
          <UserMentionChip
            key={`mention-${index}`}
            text={segment.text}
            path={segment.path}
            searchQuery={searchQuery}
            active={userMentionActive.has(index)}
          />
        )
      }
      if (segment.type === 'session') {
        return (
          <UserSessionChip
            key={`session-${index}`}
            text={segment.text}
            label={segment.label}
          />
        )
      }
      if (segment.type === 'quote') {
        return <QuotePreview key={`quote-${index}`} text={segment.text} />
      }
      if (bash && segment.text.includes('<bash-input>')) {
        return (
          <BashMessage
            key={`bash-${index}`}
            text={segment.text}
            sending={sending}
            onAbort={onAbortBash}
            searchQuery={searchQuery}
            activeMatchInItem={userTextActive.get(index)}
          />
        )
      }
      if (bash) {
        return (
          <div key={`text-${index}`} className="msg user">
            <div className="msg-body">
              <Markdown text={segment.text} breaks searchQuery={searchQuery} activeMatchIdx={userTextActive.get(index)} />
            </div>
          </div>
        )
      }
      return (
        <Markdown
          key={`text-${index}`}
          text={segment.text}
          breaks
          searchQuery={searchQuery}
          activeMatchIdx={userTextActive.get(index)}
        />
      )
    }
    // Group consecutive text+mention+quote segments into inline prose runs so a
    // sentence with @mentions or a quoted passage reads as one line with inline
    // chips. A run with NO mention/quote renders each text segment as its own
    // block (the mention-free look is unchanged); file/image segments break runs
    // and keep their block layout. Only the real-user (non-bash) path uses this.
    const renderUserBody = (segments: readonly (typeof userSegments)[number][]) => {
      const out: React.ReactNode[] = []
      let run: ProseRunItem[] = []
      const flushRun = () => {
        if (run.length === 0) return
        if (run.some(({ segment }) =>
          segment.type === 'mention' || segment.type === 'session' || segment.type === 'quote')) {
          out.push(
            <UserProseRun
              key={`prose-${run[0]!.index}`}
              items={run}
              searchQuery={searchQuery}
              textActive={userTextActive}
              mentionActive={userMentionActive}
            />,
          )
        } else {
          for (const { segment, index } of run) out.push(renderUserSegment(segment, index))
        }
        run = []
      }
      segments.forEach((segment, index) => {
        if (segment.type === 'text' || segment.type === 'mention' || segment.type === 'quote') {
          run.push({ segment, index })
        } else {
          flushRun()
          out.push(renderUserSegment(segment, index))
        }
      })
      flushRun()
      return out
    }
    // Tool results that have been consumed by their card (generic ToolCard
    // inline merge, or PlanCard / QuestionCard) are suppressed here. Only
    // ORPHAN results —whose tool_use_id matched no card —fall through to
    // the standalone bubble below, so no result is ever silently dropped.
    const allToolBlocks = blocks.filter((b) => b.type === 'tool_result')
    const toolBlocks = allToolBlocks.filter(
      (b) => typeof b.tool_use_id !== 'string' || !isResultConsumed(b.tool_use_id),
    )

    // Synthetic "conversation summary" frame that the SDK injects right
    // after compact_boundary. It has role=user because the model will
    // consume it as the next turn's input, but the human never type it.
    // Renders the fused recap card; the boundary row above it is dropped
    // by the row model when this frame is in the window.
    if (isCompactSummary) {
      return (
        <RecapCard
          msg={msg}
          boundary={compactBoundary}
          summaryText={userContent ?? ''}
          searchQuery={searchQuery}
          activeMatchIdx={activeMatchInItem}
        />
      )
    }

    // A `user` frame is synthetic (i.e. NOT type by the human) in two
    // overlapping cases:
    //   1. It carries at least one `tool_result` block — the SDK uses
    //      the user role to feed tool output back to the model.
    //      Notably, top-level tool calls like `Agent` produce a user
    //      frame with `tool_result` but NO `parent_tool_use_id` (the
    //      result goes to the *main* thread; parent_tool_use_id is only
    //      set for subagent-internal tool hops).
    //   2. It has a non-null `parent_tool_use_id` —this is a subagent
    //      (Task/Agent worker) internal conversation message,
    //      forwarded only when `forwardSubagentText: true`.
    // Real user input always has neither: parent_tool_use_id is null
    // AND content is either a string or an array of text blocks.
    const isSubagent = msg.parent_tool_use_id != null
    // `allToolBlocks` decides "is this a synthetic tool-result frame" (so
    // it never falls through to the real-user path even when every result
    // was merged into a card); `toolBlocks` (orphans only) decides what to
    // actually draw in the fallback bubble.
    const isToolResult = allToolBlocks.length > 0
    const hasOrphanResults = toolBlocks.length > 0
    if (isToolResult || isSubagent) {
      // Nothing left to show? Don't draw an empty card. This covers both
      // subagent heartbeat frames (no text, no result) AND the common new
      // case where every tool_result has been merged into its card.
      // Delegated to willRenderEmpty so renderableItems drops these BEFORE
      // they become empty Virtuoso items (see that fn's comment).
      if (willRenderEmpty(msg, isCompactSummary, isResultConsumed)) return null
      // 'subagent' only for a genuine subagent frame with no orphan result
      // to show; everything else (orphan results, or a merged-only
      // tool-result frame carrying stray text) reads as 'tool result'.
      const label = isSubagent && !hasOrphanResults ? t('msg.subagent') : t('msg.toolResult')
      // The text portion owns the first N matches (same walk order as
      // toolResultActiveMatchIdx above); light its mark only when the active
      // hit lands in the text, not in an orphan tool result below it.
      let textActiveIdx: number | undefined
      if (userQuery && activeMatchInItem != null && activeMatchInItem >= 0) {
        let textMatches = 0
        for (const b of blocks) {
          if (b.type === 'text' && typeof b.text === 'string') textMatches += countMatches(extractPlainText(b.text), userQuery)
        }
        if (activeMatchInItem < textMatches) textActiveIdx = activeMatchInItem
      }
      return (
        <div className={`msg tool-result${isSubagent && !hasOrphanResults ? ' subagent' : ''}`}>
          <div className="msg-header">
            <span>{label}</span>
          </div>
          <div className="msg-body">
            {userContent && (
              <div className="tool-result-user-text">
                <Markdown text={userContent} searchQuery={searchQuery} activeMatchIdx={textActiveIdx} />
              </div>
            )}
            {toolBlocks.map((b, i) => (
              <ToolResultBlock key={i} block={b} searchQuery={searchQuery} activeMatchIdx={toolResultActiveMatchIdx} />
            ))}
          </div>
        </div>
      )
    }

    // Real user message
    // `!` bash mode: a synthetic user message carrying <bash-input> tags.
    // Render as a BashMessage card (command + output + exit badge) instead
    // of a normal "you" bubble. The placeholder (optimistic, pre-POST) only
    // has <bash-input>; the server-injected result adds <bash-stdout> etc.
    if (userContent && userContent.includes('<bash-input>')) {
      return <>{userSegments.map((segment, index) => renderUserSegment(segment, index, true))}</>
    }
    // Other synthetic user-role messages the SDK explicitly marks non-human
    // via `origin`/`isSynthetic` (peer / channel / coordinator /
    // auto-continuation). Render as a neutral labelled card so they're
    // never misrendered as "you". For SDK versions that don't stamp those
    // fields (0.3.x), isHumanUserMessage falls back to true and this branch
    // is skipped — preserving the existing "you" rendering for real input.
    if (!isHumanUserMessage(msg)) {
      const automationOrigin = automationTurnOrigin(msg)
      if (automationOrigin) {
        const raw = userContent ?? ''
        return (
          <ToolCard
            icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
            title={t('msg.automationRun', { name: automationOrigin.name, run: automationOrigin.run })}
            hideStatus
            className="tool-card-synthetic"
          >
            {raw && (
              <div className="synthetic-message-body">
                <Markdown text={raw} searchQuery={searchQuery} activeMatchIdx={activeMatchInItem} />
              </div>
            )}
          </ToolCard>
        )
      }
      const teamOrigin = teamMessageOrigin(msg)
      if (teamOrigin) {
        const raw = userContent ?? ''
        const teamLabel = (kind: 'message' | 'notice', from: string): string =>
          kind === 'message' ? t('msg.teamMessageFrom', { from }) : t('msg.teamNoticeFrom', { from })
        // Coalesced team deliveries carry several message/notice blocks in one
        // user turn; render one labelled block per item instead of the raw
        // envelope. Malformed envelopes fall through to the single card.
        const batch = parseTeamDeliveryBatch(raw)
        if (batch) {
          const query = searchQuery?.trim()
          let remaining = activeMatchInItem != null && activeMatchInItem >= 0 ? activeMatchInItem : -1
          const activeMatchIdxByBlock = batch.map((block) => {
            if (remaining < 0 || !query) return undefined
            const total = countMatches(extractPlainText(formatTeamDeliveryBlockText(block)), query)
            if (remaining >= total) {
              remaining -= total
              return undefined
            }
            // Matches in the sender prefix are indexed (the label shows the
            // sender but is not markdown), so pass only the body-local ordinal
            // to Markdown.
            const local = remaining - countMatches(extractPlainText(teamDeliveryBlockPrefix(block)), query)
            remaining = -1
            const bodyMatches = countMatches(extractPlainText(block.body), query)
            return local >= 0 && local < bodyMatches ? local : undefined
          })
          return (
            <ToolCard
              icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
              title={t('msg.teamBatchTitle', { count: batch.length })}
              hideStatus
              className="tool-card-synthetic"
            >
              <div className="synthetic-message-body team-batch-body">
                {batch.map((block, index) => (
                  <div key={index} className="team-batch-block">
                    <div className="team-batch-block-label">
                      {teamLabel(block.kind, block.from)}
                    </div>
                    {block.body && (
                      <Markdown
                        text={block.body}
                        searchQuery={searchQuery}
                        activeMatchIdx={activeMatchIdxByBlock[index]}
                      />
                    )}
                  </div>
                ))}
              </div>
            </ToolCard>
          )
        }
        const split = teamOrigin.kind === 'team-message'
          ? splitTeamMessagePrefix(teamOrigin.from, raw)
          : splitTeamNoticePrefix(raw)
        const active = activeMatchInItem != null && split.prefix
          ? Math.max(0, activeMatchInItem - (userQuery ? countMatches(extractPlainText(split.prefix), userQuery) : 0))
          : activeMatchInItem
        const label = teamLabel(teamOrigin.kind === 'team-message' ? 'message' : 'notice', teamOrigin.from)
        return (
          <ToolCard
            icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
            title={label}
            hideStatus
            className="tool-card-synthetic"
          >
            {split.body && (
              <div className="synthetic-message-body">
                <Markdown text={split.body} searchQuery={searchQuery} activeMatchIdx={active} />
              </div>
            )}
          </ToolCard>
        )
      }
      // A monitor event batch gets its own compact card (title + verbatim
      // event lines) instead of the raw-XML neutral fallback below.
      const monitorBatch = parseMonitorEventBatch(msg)
      if (monitorBatch) {
        return <MonitorEventView batch={monitorBatch} searchQuery={searchQuery} activeMatchIdx={activeMatchInItem} />
      }
      const kind = userMessageOriginKind(msg) ?? 'system'
      return (
        <ToolCard
          icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
          title={kind}
          hideStatus
          className="tool-card-synthetic"
        >
          {userContent && (
            <div className="synthetic-message-body">
              <Markdown text={userContent} searchQuery={searchQuery} activeMatchIdx={activeMatchInItem} />
            </div>
          )}
        </ToolCard>
      )
    }
    // The queued card-root dim applies only while the turn is genuinely
    // waiting behind an in-flight turn: server-acknowledged
    // (deliveryStatus === 'queued') and not still in the optimistic pre-ack
    // 'sending' state.
    const showQueued = !sending && deliveryStatus === 'queued'
    // The live-state card row (Task 4): every mention SEGMENT of this message,
    // deduped by MentionCardRow itself. Quote-internal `@tokens` never reach
    // here — they are inside an opaque quote segment, not a mention one — and
    // the bash branch returned above never builds this list. The row is
    // transcript chrome: the inline prose chips stay the searchable surface,
    // and the row carries data-text-interaction-exclude.
    const mentionRefs: MentionRef[] = []
    for (const seg of userSegments) {
      if (seg.type === 'mention') mentionRefs.push({ path: seg.path, dir: seg.dir })
    }
    return (
      <HoverHint label={formatFullTimestamp(msg.receivedAt)} side="top" disabled={msg.receivedAt == null}>
        <div className={`msg user${sending ? ' msg-sending' : ''}${showQueued ? ' msg-queued' : ''}`}>
          <div className="msg-body" data-text-interaction-source="">
            {/* Search-hit override: foldSearchHit is computed from the same
                independent segments as the server indexes, so both Markdown
                matches and attachment-name hits pin the body open. */}
            <FoldableBody
              expanded={foldExpanded}
              forceOpen={foldSearchHit}
              onToggle={() => onToggleFold(userBodyFoldKey(msg))}
            >
              {mentionCtx.context !== null && <MentionContextCard context={mentionCtx.context} />}
              {renderUserBody(userSegments)}
            </FoldableBody>
            {mentionRefs.length > 0 && <MentionCardRow mentions={mentionRefs} />}
          </div>
        </div>
      </HoverHint>
    )
  }

  if (type === 'assistant') {
    // The CLI emits a synthetic assistant message when an upstream API error
    // breaks the turn mid-response — most commonly "API Error: Connection
    // closed mid-response. The response above may be incomplete." It's a
    // transient network blip, not a tool/model failure, so render it with
    // the interrupted (amber `!`) divider vocabulary — the same visual the
    // user sees when they manually abort a turn — instead of a normal
    // assistant bubble that parrots the CLI's raw error text.
    //
    // Detection is gated on `msg.error` (or the explicit isApiErrorMessage
    // flag) so a NORMAL assistant reply that merely quotes the phrase — e.g.
    // an explanation of this very fix — is never mis-rendered. Only error-
    // flagged assistant messages can be the synthetic disconnect; for those,
    // two transports carry different markers:
    //   • History reload: the CLI's JSONL transcript has isApiErrorMessage
    //     (absent from the SDK's streamed type, so it only surfaces via
    //     history-reader parsing the on-disk log).
    //   • Live stream: the SDK omits that flag, but the body still carries
    //     the stable CLI string "Connection closed mid-response".
    // The raw text is kept in the title for debugging.
    if (msg.isApiErrorMessage === true || typeof msg.error === 'string') {
      const apiErrText = extractMessagePlainText(msg) ?? ''
      // Hard account-level 429 (not auto-retried by the SDK — that path
      // surfaces as a transient `api_retry` system frame). The assistant
      // `rate_limit` error is fatal: the turn was rejected, so render the
      // same red `.msg.result.error` divider already used for the
      // `system/error` 429 case, with the raw SDK text kept in the title for
      // debugging. A normal reply quoting "rate limit" is never mis-rendered
      // — this branch is gated on `msg.error === 'rate_limit'`.
      if (msg.error === 'rate_limit') {
        // Fall back to the `error` enum value when the SDK omitted a text
        // body — extractMessagePlainText only falls back to `msg.error` for
        // `system` frames (not assistant), so an empty body would otherwise
        // yield an empty tooltip and drop the only debugging clue.
        return (
          <StatusRow
            tone="danger"
            mark={t('msg.rateLimited')}
            text={t('msg.rateLimitedText')}
            hoverText={apiErrText || msg.error || t('msg.rateLimit')}
            ariaLabel={t('msg.ariaRateLimit')}
          />
        )
      }
      const isDisconnected =
        msg.isApiErrorMessage === true ||
        /connection closed mid-response/i.test(apiErrText)
      if (isDisconnected) {
        return (
          <StatusRow
            tone="warn"
            mark="!"
            text={t('msg.disconnectedText')}
            hoverText={apiErrText || undefined}
            ariaLabel={t('msg.ariaDisconnected')}
          />
        )
      }
    }
    // Subagent assistant turns (from Task tool workers with
    // forwardSubagentText on) carry the same shape as main-thread
    // assistant turns but with a non-null parent_tool_use_id. Label
    // them distinctly so users can tell which model produced which
    // output —without this, a subagent's `tool_use: Bash` would look
    // identical to the main model running Bash.
    const isSubagent = msg.parent_tool_use_id != null
    // Suppress assistant messages with no visible content. The SDK can emit
    // a standalone assistant message whose only block is an empty
    // (signature-only) thinking block —BlockView renders it as null, but
    // the surrounding card would still paint an empty "— assistant" shell.
    // The visibility rule lives in willRenderEmpty so renderableItems can
    // drop these before they become empty Virtuoso items (see that fn).
    // Draft cards exempt: the live draft's content is the STORE's text (the
    // msg placeholder is empty by design) and a frozen half-card may be empty
    // after a very early interrupt — neither is a "drop this row" empty.
    if (!msg.isDraft && willRenderEmpty(msg, isCompactSummary, isResultConsumed)) return null
    // The CLI translates a 404 (model not found / no access) into an
    // assistant error message with error='model_not_found'. Offer a
    // one-click "Switch model" affordance instead of leaving the user to
    // decode the CLI's "Run /model" text (which doesn't apply to a web UI).
    const modelNotFound = msg.error === 'model_not_found'
    // In-place draft card (inline streaming — design §5.3): the body is the
    // bare-block incremental renderer. A FROZEN interrupted half-card carries
    // its text in content (rendered statically); the live row's placeholder
    // reads `draft.text` from the explicit live `(storeId, scope)`, so the
    // 80ms flushes re-render that leaf only. Cards are headerless, so draft and settled
    // share the same shell — settle continuity holds with no reserved slot.
    const draftFrozenText = msg.isDraft
      ? blocks.map((b) => (b as { type?: string; text?: string }).type === 'text' ? (b as { text?: string }).text ?? '' : '').join('')
      : ''
    // Frozen THINKING half-card: its partial text rides a thinking placeholder
    // (buildDraftRows), rendered statically by ThinkingBody.
    const draftFrozenThinking = msg.isDraft && (msg as { isThinkingDraft?: boolean }).isThinkingDraft
      ? blocks.map((b) => (b as { type?: string; thinking?: string }).type === 'thinking' ? (b as { thinking?: string }).thinking ?? '' : '').join('')
      : ''
    // The row layer already splits normal mixed assistant frames into
    // single-kind runs (message-split.ts). This in-row path remains for the
    // special frames the row splitter deliberately leaves whole (error /
    // isApiErrorMessage), and for any row that still carries several
    // renderable blocks: render them as separate bubbles while keeping the
    // row identity (and therefore its Virtuoso measurement) unchanged. Only
    // thinking-bearing frames split — a multi-block frame of plain text
    // blocks keeps the long-standing single-bubble rendering.
    const splitParts = !msg.isDraft && !msg.context_usage && !msg.usage_report
      ? blocks
        .map((block, index) => ({ block, index }))
        .filter(({ block }) => blockRendersContent(block))
      : []
    const splitThinking = splitParts.length > 1
      && splitParts.some(({ block }) => block.type === 'thinking')
    if (splitThinking) {
      return (
        <div className="msg-split">
          {splitParts.map(({ block, index }, i) => (
            <HoverHint key={index} label={formatFullTimestamp(msg.receivedAt)} side="top" disabled={!isSubagent || msg.receivedAt == null}>
              <div className={`msg assistant${isSubagent ? ' subagent' : ''}${modelNotFound ? ' msg-error-card' : ''}`}>
                <div className="msg-body" data-text-interaction-source="">
                  <BlockView
                    block={block}
                    searchQuery={searchQuery}
                    activeMatchIdx={blockActiveIdx[index]}
                    toolResultActiveMatchIdx={activeResultIdxByBlock?.[index]}
                  />
                  {modelNotFound && i === splitParts.length - 1 && onSwitchModel && (
                    <button type="button" className="btn btn-sm msg-switch-model-btn" onClick={onSwitchModel}>
                      {t('msg.switchModel')}
                    </button>
                  )}
                </div>
              </div>
            </HoverHint>
          ))}
        </div>
      )
    }
    // A settled frame whose only visible content is a thinking block renders
    // through ThinkingBody DIRECTLY, at the exact tree position the live draft
    // row uses. The finalize hand-off removes the draft row and the settled
    // row adopts its alias key + row identity (computeItemKey), so the same
    // ThinkingBody / AnimatedDetails instance receives the flip to `done` and
    // plays the fold animation. Routing it through BlockView instead inserts a
    // different component at that position, remounting a fresh closed details
    // that pins height 0 and never animates. BlockView's thinking branch
    // delegates to the same component, so the closed DOM is unchanged.
    const settledThinkingText = (() => {
      // Count VISIBLE blocks, not raw blocks: a frame carrying an empty sibling
      // (e.g. a whitespace text block beside its thinking block) still has one
      // visible part and must take the same direct slot, or the hand-off
      // remounts and snaps. `splitParts` is that renderable-only list; it is
      // empty for drafts / structured reports, which take other branches.
      if (splitParts.length !== 1) return null
      const block = splitParts[0]!.block
      if (block.type !== 'thinking') return null
      if (typeof block.thinking !== 'string' || block.thinking.trim().length === 0) return null
      return block.thinking
    })()
    return (
      <HoverHint label={formatFullTimestamp(msg.receivedAt)} side="top" disabled={!isSubagent || msg.receivedAt == null}>
        <div className={`msg assistant${isSubagent ? ' subagent' : ''}${modelNotFound ? ' msg-error-card' : ''}`}>
        <div
          className={msg.isDraft ? 'msg-body assistant-body draft-body' : 'msg-body'}
          data-text-interaction-source=""
          aria-live={msg.isDraft ? 'polite' : undefined}
          aria-atomic={msg.isDraft ? false : undefined}
        >
          {msg.isDraft ? (
            (msg as { isThinkingDraft?: boolean }).isThinkingDraft ? (
              draftFrozenThinking
                ? <ThinkingBody frozenText={draftFrozenThinking} />
                // Draft rows are only built when the store-backed session id
                // exists (MessageList gates them on it), so the live variant's
                // id is real; the `!` is a TS-only claim, not a fallback.
                : <ThinkingBody storeId={liveStoreId!} scope={liveScope!} />
            ) : (
              <DraftTextBody storeId={liveStoreId} scope={liveScope} frozenText={draftFrozenText || undefined} />
            )
          ) : settledThinkingText != null ? (
            // SAME child slot as the live draft row's ThinkingBody (position 0
            // of .msg-body) — this is what keeps the component instance alive
            // across the hand-off and lets the fold animate. Do NOT wrap this
            // branch (or the draft branch) in a Fragment: a different element
            // type at the slot remounts the block.
            <ThinkingBody text={settledThinkingText} />
          ) : (
            <>
            {/* Structured twins of `/context` and `/usage` (SDK 0.3.232 / 0.3.273)
              render as cards; the canonical markdown output stays available
              inside the collapsible below so no information is lost. */}
            {msg.context_usage && <ContextUsageReportCard usage={msg.context_usage} />}
            {msg.usage_report && <UsageReportCard report={msg.usage_report} />}
            {(msg.context_usage || msg.usage_report) ? (
              <Disclosure className="msg-report-raw" summary={t('msg.rawOutput')}>
                {blocks.map((b, i) => (
                  <BlockView key={i} block={b} searchQuery={searchQuery} activeMatchIdx={blockActiveIdx[i]} toolResultActiveMatchIdx={activeResultIdxByBlock?.[i]} />
                ))}
              </Disclosure>
            ) : (
              blocks.map((b, i) => (
                <BlockView key={i} block={b} searchQuery={searchQuery} activeMatchIdx={blockActiveIdx[i]} toolResultActiveMatchIdx={activeResultIdxByBlock?.[i]} />
              ))
            )}
            </>
          )}
          {modelNotFound && onSwitchModel && (
            <button type="button" className="btn btn-sm msg-switch-model-btn" onClick={onSwitchModel}>
              {t('msg.switchModel')}
            </button>
          )}
        </div>
        </div>
      </HoverHint>
    )
  }

  if (type === 'result') {
    const fork = resolveForkAnchor?.(msg, turnAnchors?.assistantUuid ?? null)
    return (
      <>
        {msg.terminal_reason === 'max_tokens' && <TurnMaxTokensNotice />}
        <TurnDeliveriesCard resultUuid={String(msg.uuid ?? '')} />
        <TurnTailRow
          sessionId={sessionId ?? ''}
          msg={msg}
          anchors={turnAnchors ?? { userUuid: null, assistantUuid: null }}
          forkAnchorUuid={fork?.anchorUuid ?? null}
          forkIsTurnEnd={fork?.isTurnEnd ?? false}
          copyTextForTurn={copyTextForTurn}
          onForkTurn={onForkTurn}
          onRewindTurn={onRewindTurn}
          isRewindable={isRewindable}
          onDiscardTurn={onDiscardTurn}
          isDiscardable={isDiscardable}
        />
        <TurnChangesCard sessionId={sessionId} resultUuid={String(msg.uuid ?? '')} />
      </>
    )
  }

  if (type === 'system' && msg.subtype === 'error') {
    const raw = String(msg.error ?? 'unknown error')
    if (/429|rate.?limit/i.test(raw)) {
      return (
        <StatusRow
          tone="danger"
          mark={t('msg.rateLimited')}
          text={t('msg.rateLimitedText')}
          ariaLabel={t('msg.ariaRateLimit')}
        />
      )
    }
    return (
      <StatusRow
        tone="danger"
        mark={t('msg.errorMark')}
        text={formatApiErrorForDisplay(raw)}
        hoverText={raw}
        ariaLabel={t('msg.ariaSystemError')}
      />
    )
  }

  if (type === 'system' && msg.subtype === 'compact_boundary') {
    return <RecapCard msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'local_command_output') {
    return <LocalCommandOutputView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'memory_recall') {
    return <MemoryRecallView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'permission_denied') {
    return <PermissionDeniedView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'informational') {
    return <InformationalView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'model_refusal_fallback') {
    return <ModelRefusalFallbackView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'model_refusal_no_fallback') {
    return <ModelRefusalNoFallbackView msg={msg} />
  }

  if (type === 'system' && msg.subtype === 'plugin_install') {
    return <PluginInstallView msg={msg} />
  }

  // `tool_use_summary` is a top-level type: a compact "what just happened"
  // one-liner the CLI emits after a tool cascade. Rendered as a subdued
  // summary line — the detailed tool cards above it stay untouched.
  if (type === 'tool_use_summary') {
    return <ToolUseSummaryView msg={msg} />
  }

  if (type === 'rate_limit_event') {
    return <RateLimitView msg={msg} />
  }

  return (
    <div className="msg system">
      <div className="msg-header">
        <span>
          {type}
          {msg.subtype ? ` · ${msg.subtype}` : ''}
        </span>
      </div>
    </div>
  )
})
