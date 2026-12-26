// Transcript rendering for Team delivery frames (`team-message` /
// `team-notice` user frames injected by TeamService). Two shapes share one
// fold vocabulary:
//
//   - Coalesced batch envelope (`parseTeamDeliveryBatch`): one foldable card.
//     The header is a disclosure toggle — default collapsed — showing the item
//     count and the unique senders; expanding reveals one labelled block per
//     delivery. A search hit force-opens the card and every matching block.
//   - Single delivery: a labelled synthetic card whose body clamps the same way
//     as a batch block.
//
// Block bodies clamp through FoldableBody's `maxLines` + `compact` mode:
// notices to NOTICE_CLAMP_LINES (2), messages to MESSAGE_CLAMP_LINES (4); the
// pill toggle appears only when the body overflows the clamp.
//
// Completion notices drop their model-facing boilerplate (`teammate "<name>"
// finished a turn.`) when a summary follows — the card label already names
// the sender and the notice kind. The same shared helpers feed search
// extraction (`teamDeliveryBlockBody` / `formatTeamDeliveryBlockText` /
// `teamNoticeDisplayBody`), so indexed text is exactly what renders and match
// ordinals stay aligned.
//
// Expansion state is lifted to MessageList (team-fold-context) and keyed by
// content (fold-key.ts), surviving Virtuoso row unmounts and row re-keys.
import { memo, useId, useMemo } from 'react'
import { Markdown } from '../Markdown'
import { ToolCard, ToolTile } from '../ToolCard'
import { IconMessageCircle } from '../icons/ToolIcons'
import { FoldableBody } from './FoldableBody'
import { teamBatchFoldKey, teamBlockFoldKey } from './fold-key'
import { useTeamFold } from './team-fold-context'
import { useT, type TFunction } from '../../i18n/useT'
import { countMatches, extractPlainText } from '../../search'
import {
  formatTeamDeliveryBlockText,
  parseTeamDeliveryBatch,
  splitTeamMessagePrefix,
  splitTeamNoticePrefix,
  teamDeliveryBlockBody,
  teamDeliveryBlockPrefix,
  teamDeliveryBody,
  type TeamDeliveryBatchBlock,
  type TeamMessageKind,
  type TeamMessageOrigin,
} from '../../../shared/team.js'

/** Body clamp caps in text lines: notices are glanceable status updates (2
 *  lines), messages get the longer 4-line preview. */
const NOTICE_CLAMP_LINES = 2
const MESSAGE_CLAMP_LINES = 4

function clampLines(kind: TeamMessageKind): number {
  return kind === 'notice' ? NOTICE_CLAMP_LINES : MESSAGE_CLAMP_LINES
}

function teamKindOf(origin: TeamMessageOrigin): TeamMessageKind {
  return origin.kind === 'team-notice' ? 'notice' : 'message'
}

function teamLabel(t: TFunction<'transcript'>, kind: TeamMessageKind, from: string): string {
  return kind === 'message' ? t('msg.teamMessageFrom', { from }) : t('msg.teamNoticeFrom', { from })
}

interface TeamDeliveryProps {
  /** The user frame's raw text content (prefix still attached). */
  raw: string
  searchQuery?: string
  activeMatchInItem?: number
}

/** One Team delivery frame: batch envelope card or single-message card. */
export const TeamDeliveryView = memo(function TeamDeliveryView({
  raw,
  origin,
  searchQuery,
  activeMatchInItem,
}: TeamDeliveryProps & { origin: TeamMessageOrigin }) {
  const batch = useMemo(() => parseTeamDeliveryBatch(raw), [raw])
  return batch ? (
    <TeamBatchCard
      raw={raw}
      batch={batch}
      searchQuery={searchQuery}
      activeMatchInItem={activeMatchInItem}
    />
  ) : (
    <TeamSingleCard
      raw={raw}
      origin={origin}
      searchQuery={searchQuery}
      activeMatchInItem={activeMatchInItem}
    />
  )
})

function TeamBatchCard({
  raw,
  batch,
  searchQuery,
  activeMatchInItem,
}: TeamDeliveryProps & { batch: readonly TeamDeliveryBatchBlock[] }) {
  const t = useT('transcript')
  const fold = useTeamFold()
  const bodyId = useId()
  const query = searchQuery?.trim()
  const batchKey = teamBatchFoldKey(raw)
  const senders = useMemo(
    () => Array.from(new Set(batch.map((block) => block.from))).join(', '),
    [batch],
  )
  // `matchCounts` is the indexed text (sender/kind prefix + body) — the same
  // space the search index and the active-ordinal walk use. `bodyMatchCounts`
  // counts the markdown body alone: only blocks that will actually paint a
  // <mark> force-open past the clamp (a prefix-only hit leaves the body
  // clamped; the label is not markdown).
  const matchCounts = useMemo(
    () => batch.map((block) => (
      query ? countMatches(extractPlainText(formatTeamDeliveryBlockText(block)), query) : 0
    )),
    [batch, query],
  )
  const bodyMatchCounts = useMemo(
    () => batch.map((block) => (
      query ? countMatches(extractPlainText(teamDeliveryBlockBody(block)), query) : 0
    )),
    [batch, query],
  )
  // Hit-gated: MessageList passes `searchQuery` only to rows that matched
  // (`searchQueryForRow`), and the gate below makes the card independent of
  // that — a non-matching batch stays collapsed/clamped even if a caller
  // passes the live query.
  const searchHit = matchCounts.some((count) => count > 0)
  // Default collapsed; a matching search force-opens, but an explicit user
  // choice (tri-state Map) wins either way — so clicking the header during a
  // search collapses the batch and clicking again re-opens it.
  const open = fold.batchChoice.get(batchKey) ?? searchHit
  // Per-block active-match routing (same contract as before the fold): walk
  // the blocks' match counts until the active ordinal lands in one; prefix
  // matches are indexed but the label is not markdown, so subtract them and
  // pass only the body-local ordinal to Markdown.
  const activeByBlock = useMemo(() => {
    const out: Array<number | undefined> = batch.map(() => undefined)
    if (!query || activeMatchInItem == null || activeMatchInItem < 0) return out
    let remaining = activeMatchInItem
    for (let index = 0; index < batch.length; index++) {
      const block = batch[index]!
      const total = matchCounts[index] ?? 0
      if (remaining >= total) {
        remaining -= total
        continue
      }
      const local = remaining - countMatches(extractPlainText(teamDeliveryBlockPrefix(block)), query)
      const bodyMatches = bodyMatchCounts[index] ?? 0
      if (local >= 0 && local < bodyMatches) out[index] = local
      break
    }
    return out
  }, [batch, query, activeMatchInItem, matchCounts, bodyMatchCounts])

  return (
    <ToolCard
      icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
      title={t('msg.teamBatchTitle', { count: batch.length })}
      subtitle={senders}
      hideStatus
      className="tool-card-synthetic team-batch-card"
      headerToggle={{
        expanded: open,
        onToggle: () => fold.setBatchOpen(batchKey, !open),
        controls: open ? bodyId : undefined,
      }}
    >
      {open ? (
        <div id={bodyId} className="synthetic-message-body team-batch-body">
          {batch.map((block, index) => {
            const blockKey = teamBlockFoldKey(block.kind, block.from, block.body)
            return (
              <TeamBlockView
                key={index}
                block={block}
                expanded={fold.blockOpen.has(blockKey)}
                forceOpen={(bodyMatchCounts[index] ?? 0) > 0}
                onToggle={() => fold.toggleBlock(blockKey)}
                searchQuery={searchQuery}
                activeMatchIdx={activeByBlock[index]}
              />
            )
          })}
        </div>
      ) : null}
    </ToolCard>
  )
}

function TeamBlockView({
  block,
  expanded,
  forceOpen,
  onToggle,
  searchQuery,
  activeMatchIdx,
}: {
  block: TeamDeliveryBatchBlock
  expanded: boolean
  forceOpen: boolean
  onToggle: () => void
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const t = useT('transcript')
  const body = teamDeliveryBlockBody(block)
  return (
    <div className="team-batch-block">
      <div className="team-batch-block-label">{teamLabel(t, block.kind, block.from)}</div>
      {body && (
        <FoldableBody
          expanded={expanded}
          forceOpen={forceOpen}
          onToggle={onToggle}
          maxLines={clampLines(block.kind)}
          compact
        >
          <Markdown text={body} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
        </FoldableBody>
      )}
    </div>
  )
}

function TeamSingleCard({
  raw,
  origin,
  searchQuery,
  activeMatchInItem,
}: TeamDeliveryProps & { origin: TeamMessageOrigin }) {
  const t = useT('transcript')
  const fold = useTeamFold()
  const kind = teamKindOf(origin)
  const split = kind === 'message'
    ? splitTeamMessagePrefix(origin.from, raw)
    : splitTeamNoticePrefix(raw)
  const body = teamDeliveryBody(kind, split.body)
  const query = searchQuery?.trim()
  // Hit-gated on the visible body's marks: a query that only matches the
  // sender/kind prefix leaves the card clamped (no <mark> is hidden).
  const bodyMatches = query ? countMatches(extractPlainText(body), query) : 0
  const active = activeMatchInItem != null && split.prefix
    ? Math.max(0, activeMatchInItem - (query ? countMatches(extractPlainText(split.prefix), query) : 0))
    : activeMatchInItem
  const foldKey = teamBlockFoldKey(kind, origin.from, split.body)
  return (
    <ToolCard
      icon={<ToolTile tone="neutral"><IconMessageCircle /></ToolTile>}
      title={teamLabel(t, kind, origin.from)}
      hideStatus
      className="tool-card-synthetic"
    >
      {body && (
        <div className="synthetic-message-body">
          <FoldableBody
            expanded={fold.blockOpen.has(foldKey)}
            forceOpen={bodyMatches > 0}
            onToggle={() => fold.toggleBlock(foldKey)}
            maxLines={clampLines(kind)}
            compact
          >
            <Markdown text={body} searchQuery={searchQuery} activeMatchIdx={active} />
          </FoldableBody>
        </div>
      )}
    </ToolCard>
  )
}
