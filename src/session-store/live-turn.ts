/** Live-turn state owner: streaming delta accumulation, finalized-text
 *  pruning, and the LIVE_TURN_FLUSH coalesce+draft fold.
 *
 *  State is partitioned by thread scope (`main` or `agent:<tool_use_id>`), so
 *  a sidechain round never touches the main transcript's live state and its
 *  own view can read a complete draft. Each scope owns `liveTurn`, `draft` /
 *  `draftSeq`, `thinkingDraft` / `thinkingSeq`, `frozenDrafts` and
 *  `draftRowKeys`.
 *
 *  `apiRetry` / `thinkingTokens` transient routing is NOT owned here — those
 *  are decided in `applyMessage`'s apiRetry/thinkingTokens branch and remain
 *  main-scope only.
 *
 *  The functions are pure `mirror → mirror` transforms so the reducer can
 *  compose them with `withMirror(state, fn(state.mirror, …))` without the live-
 *  turn layer needing to know about `SessionState` or `ClientIntent`. */

import type { SdkMessage } from '../types'
import type {
  ActivePhase,
  LiveScope,
  LiveScopeState,
  LiveTurnSegment,
  ServerMirror,
  SubagentStatus,
} from './types'
import { MAIN_LIVE_SCOPE, agentLiveScope } from './types'
import { appendDraftText, appendDraftThinking, supersedeDraft, type FrozenDraft } from './draft-state'

export function createLiveScopeState(): LiveScopeState {
  return {
    liveTurn: null,
    draft: null,
    frozenDrafts: [],
    draftRowKeys: {},
    draftSeq: 0,
    thinkingDraft: null,
    thinkingSeq: 0,
    closed: false,
  }
}

/** The live scope a message belongs to: its sidechain parent id, or `main`. */
export function liveScopeOf(message: Pick<SdkMessage, 'parent_tool_use_id'>): LiveScope {
  return message.parent_tool_use_id != null
    ? agentLiveScope(message.parent_tool_use_id)
    : MAIN_LIVE_SCOPE
}

function sidechainToolUseId(scope: LiveScope): string {
  return scope.slice('agent:'.length)
}

function replaceLiveScope(mirror: ServerMirror, scope: LiveScope, next: LiveScopeState): ServerMirror {
  if (mirror.liveScopes.get(scope) === next) return mirror
  const liveScopes = new Map(mirror.liveScopes)
  liveScopes.set(scope, next)
  return { ...mirror, liveScopes }
}

/** Update one scope's live-turn accumulator from a `stream_event` message. */
export function updateLiveTurnMirror(mirror: ServerMirror, message: SdkMessage): ServerMirror {
  if (message.type !== 'stream_event') return mirror
  return updateLiveTurnForEvent(
    mirror,
    message.parent_tool_use_id ?? null,
    typeof message.uuid === 'string' ? message.uuid : undefined,
    message.event,
  )
}

/** Field-level core shared by the single-message path (`updateLiveTurnMirror`)
 *  and the batched `stream-events` reducer path — one implementation so the
 *  two ingress shapes cannot drift. Ignores malformed/unrecognised events
 *  (identity return). */
export function updateLiveTurnForEvent(
  mirror: ServerMirror,
  parentToolUseId: string | null | undefined,
  uuid: string | undefined,
  rawEvent: unknown,
): ServerMirror {
  const event = rawEvent as Record<string, unknown> | undefined
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') return mirror

  const scope = parentToolUseId != null ? agentLiveScope(parentToolUseId) : MAIN_LIVE_SCOPE
  const current = mirror.liveScopes.get(scope)
  // A settled sidechain scope is closed: its owner's terminal/dismissed record
  // means late stream frames must not reopen a live draft (a dismissed async
  // subagent keeps streaming). A frame for an already-terminal owner never
  // opens or extends a scope either; unknown owners stay conservatively live.
  if (scope !== MAIN_LIVE_SCOPE) {
    if (current?.closed) return mirror
    if (liveScopeOwnerStatus(mirror, scope) === 'terminal') return mirror
  }
  const previous = current ?? createLiveScopeState()
  let liveTurn = previous.liveTurn
  let thinkingDraft = previous.thinkingDraft
  let draft = previous.draft
  const created = liveTurn === null
  if (!liveTurn) {
    liveTurn = {
      turnId: typeof uuid === 'string' ? uuid : `turn:${scope}:${mirror.eventCount + 1}`,
      phase: null,
      textChunks: [],
      thinkingChunks: [],
      thinkingBlockIndex: null,
      thinkingDone: false,
      flushedText: [],
      startedAt: Date.now(),
      lastDeltaAt: Date.now(),
      dirty: false,
    }
  }

  if (event.type === 'message_start') {
    // A new API response in this scope is starting. In a normal next round the
    // prior assistant finalize already superseded the draft to null and pruned
    // the segments, so there is nothing to reset (fall through to the identity
    // path). The case that DOES need handling is a mid-stream ROUND REPLAY: the
    // server re-issued a dropped round and its partial content is still here —
    // discard it so the replayed content does not append onto it (→ doubled).
    const hasContent =
      liveTurn.flushedText.length > 0 ||
      liveTurn.textChunks.length > 0 ||
      liveTurn.thinkingChunks.length > 0
    if (hasContent || previous.draft || previous.thinkingDraft) {
      liveTurn = {
        ...liveTurn,
        flushedText: [],
        textChunks: [],
        thinkingChunks: [],
        thinkingBlockIndex: null,
        thinkingDone: false,
      }
      thinkingDraft = null
      draft = null
    }
  } else if (event.type === 'message_delta') {
    const usage = (event as { usage?: Record<string, unknown> }).usage
    const outputTokens = usage?.output_tokens
    if (typeof outputTokens === 'number') {
      liveTurn = {
        ...liveTurn,
        outputTokens,
        lastDeltaAt: Date.now(),
      }
    }
  } else if (event.type === 'content_block_start') {
    const block = (event as { content_block?: Record<string, unknown> }).content_block
    if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
      // redacted_thinking is the block the thinking-tokens estimate was
      // originally built for — without this the phase stays null/stale and
      // the WorkingBubble labels the estimate's own phase "Working". Skip the
      // spread when nothing changes so the identity short-circuit below still
      // holds for a no-op start (thinking → thinking, same index).
      const index = typeof event.index === 'number' ? event.index : null
      if (liveTurn.phase !== 'thinking' || liveTurn.thinkingBlockIndex !== index || liveTurn.thinkingDone) {
        liveTurn = { ...liveTurn, phase: 'thinking', thinkingBlockIndex: index, thinkingDone: false }
      }
    } else if (block?.type === 'text') {
      liveTurn = { ...liveTurn, phase: 'writing' }
    } else if (block?.type === 'tool_use') {
      liveTurn = { ...liveTurn, phase: { type: 'tool_use', name: String(block.name ?? 'tool') } }
    }
  } else if (event.type === 'content_block_delta') {
    const delta = (event as { delta?: Record<string, unknown> }).delta
    const text = delta?.text
    if (typeof text === 'string') {
      liveTurn = {
        ...liveTurn,
        textChunks: [...liveTurn.textChunks, { text }],
        lastDeltaAt: Date.now(),
        dirty: true,
      }
    } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      // Thinking text feeds ONLY the thinking accumulator — never textChunks /
      // flushedText.
      liveTurn = {
        ...liveTurn,
        thinkingChunks: [...liveTurn.thinkingChunks, { text: delta.thinking }],
        dirty: true,
      }
    }
  } else if (event.type === 'content_block_stop') {
    // The thinking block's stop folds its row closed. Flip thinkingDraft.done
    // immediately when the draft exists; when the stop lands BEFORE the first
    // fold (whole block inside the 80ms window), thinkingDone carries the
    // signal to the flush and dirty arms it.
    if (liveTurn.thinkingBlockIndex != null && event.index === liveTurn.thinkingBlockIndex) {
      liveTurn = { ...liveTurn, thinkingBlockIndex: null, thinkingDone: true, dirty: true }
      if (thinkingDraft && !thinkingDraft.done) {
        thinkingDraft = { ...thinkingDraft, done: true }
      }
    }
  } else if (event.type === 'message_stop') {
    liveTurn = {
      ...liveTurn,
      outputTokens: undefined,
    }
  }

  // Identity short-circuit: when nothing touched this scope's liveTurn or
  // thinkingDraft (and no liveTurn was seeded from null) — an unrecognised
  // event type, or a thinking→thinking start that didn't change phase — leave
  // the mirror untouched. Since we always clone `liveTurn` when it was seeded
  // from null, compare reference identity against the previous value.
  if (
    !created &&
    liveTurn === previous.liveTurn &&
    thinkingDraft === previous.thinkingDraft &&
    draft === previous.draft
  ) {
    return mirror
  }
  return replaceLiveScope(mirror, scope, { ...previous, liveTurn, thinkingDraft, draft })
}

/** Prune the finalized assistant's streamed text from THIS scope's live-turn
 *  accumulator.
 *
 *  API responses within a scope are strictly serial, so when a finalized
 *  `assistant` message arrives for a scope, every segment streamed so far in
 *  that scope belongs to an already-finalized response — including the ≤80ms
 *  unflushed tail, which is contained in the finalized text. Dropping all of
 *  them keeps the next LIVE_TURN_FLUSH from duplicating settled text. The
 *  accumulator itself stays (phase is still the scope's phase source until
 *  the scope settles or the next start). */
export function pruneFinalizedLiveTurnText(mirror: ServerMirror, message: SdkMessage): ServerMirror {
  if (message.type !== 'assistant') return mirror
  const scope = liveScopeOf(message)
  const state = mirror.liveScopes.get(scope)
  const liveTurn = state?.liveTurn
  if (!state || !liveTurn) return mirror
  const hasText =
    liveTurn.flushedText.length > 0 ||
    liveTurn.textChunks.length > 0 ||
    liveTurn.thinkingChunks.length > 0
  if (!hasText) return mirror
  return replaceLiveScope(mirror, scope, {
    ...state,
    liveTurn: {
      ...liveTurn,
      flushedText: [],
      textChunks: [],
      thinkingChunks: [],
    },
  })
}

/** A finalized assistant message takes over its scope's draft row(s): the
 *  content-typed hand-off aliases the message uuid to the draft key (the row
 *  keeps its identity across settle) and clears that draft. Thinking-bearing
 *  frames take over the thinking row; text-bearing frames take over the text
 *  draft; a rare merged thinking+text frame clears both and aliases the TEXT
 *  key (the reply row is the draft heir). */
export function supersedeFinalizedDrafts(
  mirror: ServerMirror,
  message: SdkMessage,
  messageUuid: string,
): ServerMirror {
  if (message.type !== 'assistant') return mirror
  const scope = liveScopeOf(message)
  const state = mirror.liveScopes.get(scope)
  if (!state) return mirror
  const blocks = Array.isArray(message.message?.content) ? message.message.content : []
  const hasThinking = blocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')
  const hasText = blocks.some((b) => b.type === 'text')
  let next = state
  if (hasThinking && next.thinkingDraft) {
    const { aliasEntry } = supersedeDraft(next.thinkingDraft, messageUuid)
    next = {
      ...next,
      thinkingDraft: null,
      draftRowKeys: { ...next.draftRowKeys, [aliasEntry[0]]: aliasEntry[1] },
    }
  }
  if (hasText && next.draft) {
    const { aliasEntry } = supersedeDraft(next.draft, messageUuid)
    next = {
      ...next,
      draft: null,
      draftRowKeys: { ...next.draftRowKeys, [aliasEntry[0]]: aliasEntry[1] },
    }
  } else if (hasText && scope !== MAIN_LIVE_SCOPE) {
    // A settled sidechain scope froze its residual as an unanchored tail
    // half-card; a finalized assistant frame arriving after the owner's
    // terminal/dismissed status salvages that text, so drop the tail card and
    // alias the frame to its key (no duplicate partial row).
    const { frozen, frozenDrafts } = takeTailFrozenText(next)
    if (frozen) {
      next = {
        ...next,
        frozenDrafts,
        draftRowKeys: { ...next.draftRowKeys, [messageUuid]: frozen.key },
      }
    }
  }
  return next === state ? mirror : replaceLiveScope(mirror, scope, next)
}

/** Fold every dirty scope's unflushed chunks into `flushedText`/drafts at the
 *  80ms flush cadence. Identity-stable per scope: only dirty scopes are
 *  rebuilt; a mirror with no dirty scope is returned verbatim. */
export function flushLiveTurn(mirror: ServerMirror): ServerMirror {
  let liveScopes: Map<LiveScope, LiveScopeState> | null = null
  for (const [scope, state] of mirror.liveScopes) {
    const liveTurn = state.liveTurn
    if (!liveTurn || !liveTurn.dirty) continue
    let next: LiveScopeState
    if (liveTurn.textChunks.length === 0 && liveTurn.thinkingChunks.length === 0) {
      next = { ...state, liveTurn: { ...liveTurn, dirty: false } }
    } else {
      let flushed = liveTurn.flushedText
      let draft = state.draft
      let draftSeq = state.draftSeq
      if (liveTurn.textChunks.length > 0) {
        const text = liveTurn.textChunks.map((c) => c.text).join('')
        if (text) {
          flushed = liveTurn.flushedText.slice()
          const tail = flushed[flushed.length - 1]
          if (tail) flushed[flushed.length - 1] = { text: tail.text + text }
          else flushed.push({ text })
          draftSeq = draft ? draftSeq : draftSeq + 1
          draft = appendDraftText(draft, draftSeq, text, scope)
        }
      }
      // Thinking fold (parallel, independent key namespace). thinkingDone
      // carries a stop that landed before the first fold.
      let thinkingDraft = state.thinkingDraft
      let thinkingSeq = state.thinkingSeq
      const thinkingText = liveTurn.thinkingChunks.map((c) => c.text).join('')
      if (thinkingText) {
        thinkingSeq = thinkingDraft ? thinkingSeq : thinkingSeq + 1
        thinkingDraft = appendDraftThinking(thinkingDraft, thinkingSeq, thinkingText, scope)
      }
      if (thinkingDraft && liveTurn.thinkingDone && !thinkingDraft.done) {
        thinkingDraft = { ...thinkingDraft, done: true }
      }
      next = {
        ...state,
        draft,
        draftSeq,
        thinkingDraft,
        thinkingSeq,
        liveTurn: {
          ...liveTurn,
          flushedText: flushed,
          textChunks: [],
          thinkingChunks: [],
          dirty: false,
        },
      }
    }
    if (liveScopes === null) liveScopes = new Map(mirror.liveScopes)
    liveScopes.set(scope, next)
  }
  if (liveScopes === null) return mirror
  return { ...mirror, liveScopes }
}

type FrozenText = Extract<FrozenDraft, { kind: 'text' }>
type FrozenTextPlacement =
  | { anchorUuid: NonNullable<FrozenText['anchorUuid']> }
  | { placement: NonNullable<FrozenText['placement']> }

/** Remove the last tail-placed text half-card from a scope, returning it with
 *  the remaining frozen list (original list ref when none matched). */
function takeTailFrozenText(state: LiveScopeState): {
  frozen?: FrozenText
  frozenDrafts: readonly FrozenDraft[]
} {
  for (let i = state.frozenDrafts.length - 1; i >= 0; i--) {
    const frozen = state.frozenDrafts[i]!
    if (frozen.kind === 'text' && frozen.placement === 'tail') {
      return {
        frozen,
        frozenDrafts: state.frozenDrafts.filter((_, idx) => idx !== i),
      }
    }
  }
  return { frozenDrafts: state.frozenDrafts }
}

/** Freeze a scope's residual text (flushed draft + unflushed chunks) as one
 *  text half-card. Returns the original refs when there is no non-blank text. */
function freezeResidualText(
  state: LiveScopeState,
  scope: LiveScope,
  placement: FrozenTextPlacement,
): Pick<LiveScopeState, 'frozenDrafts' | 'draftSeq'> {
  const unflushed = state.liveTurn?.textChunks.map((c) => c.text).join('') ?? ''
  const residual = (state.draft?.text ?? '') + unflushed
  if (residual.trim() === '') {
    return { frozenDrafts: state.frozenDrafts, draftSeq: state.draftSeq }
  }
  let draftSeq = state.draftSeq
  let key = state.draft?.key
  if (!key) {
    draftSeq += 1
    key = appendDraftText(null, draftSeq, '', scope).key
  }
  return {
    draftSeq,
    frozenDrafts: [
      ...state.frozenDrafts,
      { kind: 'text', key, text: residual, ...placement },
    ],
  }
}

/** Freeze a scope's residual text draft into a tail-anchored interrupted
 *  half-card and clear its live state. Sidechain scopes have no `result`
 *  frame to anchor to, so the frozen row is appended after the scope's rows.
 *  Main-scope turn-end freezing stays in `finishMainTurnForResult` (it
 *  anchors to the result uuid). */
export function settleLiveScope(mirror: ServerMirror, scope: LiveScope): ServerMirror {
  if (scope === MAIN_LIVE_SCOPE) return mirror
  const state = mirror.liveScopes.get(scope)
  if (!state || state.closed) return mirror
  const frozen = freezeResidualText(state, scope, { placement: 'tail' })
  return replaceLiveScope(mirror, scope, {
    ...state,
    liveTurn: null,
    draft: null,
    thinkingDraft: null,
    ...frozen,
    closed: true,
  })
}

function isLiveSidechainStatus(status: SubagentStatus): boolean {
  return status === 'running' || status === 'background' || status === 'pending'
}

function ownerStatusFrom(status: SubagentStatus): LiveOwnerStatus {
  return isLiveSidechainStatus(status) ? 'active' : 'terminal'
}

type LiveOwnerStatus = 'active' | 'terminal' | 'unknown'

/** Whether a sidechain scope's owning lifecycle record is in flight. Unknown
 *  owners are left untouched by reconciliation (never settled, never reopened);
 *  a frame for an unindexed owner can still open a scope conservatively. */
function liveScopeOwnerStatus(mirror: ServerMirror, scope: LiveScope): LiveOwnerStatus {
  if (scope === MAIN_LIVE_SCOPE) return 'active'
  const toolUseId = sidechainToolUseId(scope)
  const subagent = mirror.activeSubagents.get(toolUseId)
  if (subagent) return ownerStatusFrom(subagent.status)
  for (const workflow of mirror.activeWorkflows.values()) {
    if (workflow.toolUseId === toolUseId) return ownerStatusFrom(workflow.status)
    const child = workflow.childAgents.find((c) => c.toolUseId === toolUseId)
    if (child) return ownerStatusFrom(child.status)
  }
  const skill = mirror.activeSkills.get(toolUseId)
  if (skill) return ownerStatusFrom(skill.status)
  return 'unknown'
}

/** Reopen a closed scope whose owner became active again (a turn-end sweep can
 *  mis-settle an async agent to `interrupted`; TASKS_SNAPSHOT then rescues it
 *  to `background`). Fold the tail half-card back into the live draft so later
 *  deltas continue ONE row and a finalized assistant supersedes it instead of
 *  leaving a duplicate frozen tail beside a new draft. */
function reopenLiveScope(mirror: ServerMirror, scope: LiveScope): ServerMirror {
  const state = mirror.liveScopes.get(scope)
  if (!state || !state.closed) return mirror
  const { frozen, frozenDrafts } = takeTailFrozenText(state)
  const next: LiveScopeState = {
    ...state,
    closed: false,
    ...(frozen
      ? { draft: { key: frozen.key, text: frozen.text }, frozenDrafts }
      : {}),
  }
  return replaceLiveScope(mirror, scope, next)
}

/** Synchronize sidechain live scopes with their owning lifecycle records:
 *  settle terminal/dismissed scopes (freezing residual text). Unknown and
 *  active owners are left as-is; reopening a closed scope is explicit through
 *  `reopenLiveScopes` (TASKS_SNAPSHOT rescue only) so a historical record
 *  re-seeded by page-back cannot reopen a settled scope. Idempotent and
 *  identity-stable when nothing changes. */
export function reconcileLiveScopes(mirror: ServerMirror): ServerMirror {
  let next = mirror
  for (const scope of mirror.liveScopes.keys()) {
    if (scope === MAIN_LIVE_SCOPE) continue
    if (liveScopeOwnerStatus(next, scope) === 'terminal') {
      next = settleLiveScope(next, scope)
    }
  }
  return next
}

/** Owner ids whose existing record transitioned terminal → active in an update
 *  (TASKS_SNAPSHOT's rescue of a falsely settled async agent). */
export function rescuedLiveOwnerIds(
  before: ServerMirror['activeSubagents'],
  after: ServerMirror['activeSubagents'],
): ReadonlySet<string> {
  const rescued = new Set<string>()
  for (const [id, record] of after) {
    const prev = before.get(id)
    if (prev && isLiveSidechainStatus(record.status) && !isLiveSidechainStatus(prev.status)) {
      rescued.add(id)
    }
  }
  return rescued
}

/** Reopen closed scopes for the given rescued owner ids. Only an explicit
 *  record transition may reopen; a page-back re-seed cannot. */
export function reopenLiveScopes(
  mirror: ServerMirror,
  ownerIds: ReadonlySet<string>,
): ServerMirror {
  if (ownerIds.size === 0) return mirror
  let next = mirror
  for (const id of ownerIds) {
    const scope = agentLiveScope(id)
    const state = next.liveScopes.get(scope)
    if (state?.closed) next = reopenLiveScope(next, scope)
  }
  return next
}

/** Drop sidechain live scopes whose owning records were hard-evicted
 *  (retracted messages). The main scope is untouched. */
export function dropLiveScopesForOwners(
  mirror: ServerMirror,
  ownerIds: ReadonlySet<string>,
): ServerMirror {
  if (ownerIds.size === 0 || mirror.liveScopes.size === 0) return mirror
  let liveScopes: Map<LiveScope, LiveScopeState> | null = null
  for (const scope of mirror.liveScopes.keys()) {
    if (scope === MAIN_LIVE_SCOPE) continue
    if (!ownerIds.has(sidechainToolUseId(scope))) continue
    if (liveScopes === null) liveScopes = new Map(mirror.liveScopes)
    liveScopes.delete(scope)
  }
  return liveScopes === null ? mirror : { ...mirror, liveScopes }
}

/** Main-scope turn end (`result` frame): freeze a still-live text draft (plus
 *  its unflushed tail, if the result landed inside the 80ms window) as an
 *  interrupted half-card anchored to the result frame, clear the draft and
 *  thinking row, and null the live-turn accumulator. */
export function finishMainTurnForResult(mirror: ServerMirror, resultUuid: string): ServerMirror {
  const state = mirror.liveScopes.get(MAIN_LIVE_SCOPE)
  if (!state) return mirror
  const frozen = freezeResidualText(state, MAIN_LIVE_SCOPE, { anchorUuid: resultUuid })
  const next: LiveScopeState = {
    ...state,
    ...frozen,
    draft: null,
    thinkingDraft: null,
    liveTurn: null,
  }
  return replaceLiveScope(mirror, MAIN_LIVE_SCOPE, next)
}

/** Drop all live state (terminated session: no further frame can settle
 *  anything). Frozen drafts and row aliases go too — the session is dead. */
export function clearAllLiveScopes(mirror: ServerMirror): ServerMirror {
  return mirror.liveScopes.size === 0 ? mirror : { ...mirror, liveScopes: new Map() }
}

/** Main-scope streaming text projected to SessionSnapshot.streamingContent. */
export function mainStreamingContent(mirror: ServerMirror): string | null {
  const liveTurn = mirror.liveScopes.get(MAIN_LIVE_SCOPE)?.liveTurn
  return liveTurn ? joinLiveTurnSegments(liveTurn.flushedText) : null
}

export function mainActivePhase(mirror: ServerMirror): ActivePhase {
  return mirror.liveScopes.get(MAIN_LIVE_SCOPE)?.liveTurn?.phase ?? null
}

const streamedTextMemo = new WeakMap<LiveTurnSegment[], string>()
export function joinLiveTurnSegments(segments: LiveTurnSegment[]): string {
  const memoed = streamedTextMemo.get(segments)
  if (memoed !== undefined) return memoed
  const joined = segments.map((s) => s.text).join('')
  streamedTextMemo.set(segments, joined)
  return joined
}

/** Flatten a tool_result `content` payload to a plain string for signature
 *  sniffing (used by the async-ack detector in the index pipeline). Accepts a
 *  string directly or an array of content blocks (joining the `text` blocks).
 *  Returns '' for anything else — the ack signature regex simply won't match.
 *
 *  Kept here rather than in normalize.ts so it doesn't depend on
 *  normalize.ts's private textOfContent; the live-turn module is a leaf with
 *  no normalize dependency, which is what lets the reducer import it without
 *  reopening the `types ↔ normalize` type cycle Task 1 closed. Exported for
 *  the reducer's index path to call. */
export function resultContentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: unknown }>)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}
