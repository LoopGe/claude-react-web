// The mention pipeline: ONE place that turns mention tokens into (a) rewritten
// action tokens and (b) the shared `[mention-context …]` envelope.
//
// Why a pipeline and not three ad-hoc branches in the route:
// - The envelope has ONE ceiling (`MENTION_CONTEXT_MAX_BYTES`) and ONE ref cap
//   (`MENTION_REF_LIMIT`). When each family allocated its own budget the caps
//   could drift (sessions took the full ceiling, links got the remainder only
//   because the route remembered to pass it).
// - Fail-open is per family: a throwing resolver drops that family's group, the
//   user's own directives and the other family still ship.
// - A new source (a plugin-contributed one, a fourth payload kind) registers a
//   `PayloadFamily` instead of editing the send route.
//
// Two phases, deliberately separate:
// 1. REWRITE — action tokens (`@agent:`, `$skill`, `@plugin:`) are consumed
//    before any scan, because they change the text a payload scan sees.
// 2. RESOLVE — payload families (`session`, `url`, `file`) collect refs from
//    the rewritten text; refs are capped across families by document order, then
//    each family builds one envelope group. Actions do not go through a family:
//    `$skill` bodies are provider-side (7.4/7.6) and `@plugin:` gets a host
//    descriptor block built from the applied list (7.7).
//
// Registry order = envelope section order = budget order. Sessions are
// resolved before links, links before file ranges, so each family receives
// what the earlier ones left of the ceiling; reordering the registry changes
// both, on purpose.

import { ACTION_MENTION_LIMIT, rewriteActionMentions, type ActionCatalogs, type ActionMention } from '../shared/mention-actions.js'
import { collectSessionReferences, SESSION_MENTION_SCHEME } from '../shared/session-mention.js'
import { collectUrlReferences, URL_MENTION_PREFIX } from '../shared/url-mention.js'
import { MENTION_PATTERN_G, parseFileMention } from '../shared/file-mention.js'
import { insideInertRegion, messageInertRegions } from '../shared/quote-run.js'
import type { ScheduledSendContentBlock } from '../shared/scheduled-send.js'
import { buildSessionContextGroup, type SessionTranscriptSource } from './session-reference.js'
import { buildUrlContextGroup } from './url-reference.js'
import { buildActionContextGroup } from './mention-actions.js'
import { buildFileRangeContextGroup, type FileRangeRef } from './file-reference.js'
import {
  contextGroupBytes,
  MENTION_CONTEXT_MAX_BYTES,
  renderMentionContext,
  type ContextGroup,
} from './mention-context.js'
import { createLogger } from './log.js'

/** ONE reference cap per message across payload kinds (spec §6: maxRefs=3). */
export const MENTION_REF_LIMIT = 3

const log = createLogger('mentions')

export interface MentionPipelineContext {
  /** Transcript reader for session refs; other families ignore it. */
  source: SessionTranscriptSource
  /** The session the message is being sent to (self-refs are excluded). */
  targetId: string
  signal: AbortSignal
}

/** What a family's async resolution contributes to the envelope. */
export interface FamilyBuild {
  group: ContextGroup
  /** Refs the family resolved (payload refs only — actions count separately). */
  refCount: number
  bytes: number
  trimmed: boolean
}

/**
 * One payload source. `collect` is sync and cheap (regex/scan only, no IO);
 * `build` does the reads. The ref type is `unknown` at the registry boundary so
 * heterogeneous families can share one list; each family narrows its own refs
 * inside `build`, where the type is guaranteed by its own `collect`.
 */
export interface PayloadFamily {
  id: string
  /** Cheap pre-check: false means no scan and no read for this family. */
  mayMatch(text: string): boolean
  collect(text: string, context: MentionPipelineContext): Array<{ index: number; ref: unknown }>
  build(refs: readonly unknown[], context: MentionPipelineContext, budgetBytes: number): Promise<FamilyBuild | null>
  /** Relative entitlement when the envelope is tight (a derived, window-scaled
   *  ceiling). Registry order alone would let the first family eat everything
   *  and render later refs `unavailable`, so each surviving family is reserved
   *  `ceiling × weight / Σweights`. Default 1. Ignored at the full ceiling,
   *  where there is room for every ref. */
  weight?: number
}

/** Session refs: structured tokens, resolved with the per-ref/总 budgets inside
 *  `buildSessionContextGroup`, constrained by the envelope's remaining bytes. */
function sessionFamily(): PayloadFamily {
  return {
    id: 'session',
    weight: 3,
    mayMatch: (text) => text.includes('@[') || text.includes(SESSION_MENTION_SCHEME),
    collect: (text, context) =>
      collectSessionReferences(text, { limit: MENTION_REF_LIMIT, excludeId: context.targetId })
        .map((ref) => ({ index: ref.index, ref })),
    build: async (refs, context, budgetBytes) => {
      const built = await buildSessionContextGroup(
        context.source,
        context.targetId,
        refs as Array<{ id: string; label: string; index: number }>,
        { signal: context.signal, totalBudgetBytes: budgetBytes },
      )
      if (built === null) return null
      return { group: built.group, refCount: built.totals.refCount, bytes: built.totals.bytes, trimmed: built.totals.trimmed }
    },
  }
}

/** Typed URL refs: fetched in parallel, truncated per ref and by the envelope's
 *  remaining bytes. */
function urlFamily(): PayloadFamily {
  return {
    id: 'url',
    weight: 1,
    mayMatch: (text) => text.includes(URL_MENTION_PREFIX),
    collect: (text) =>
      collectUrlReferences(text, { limit: MENTION_REF_LIMIT })
        .map((ref) => ({ index: ref.index, ref })),
    build: async (refs, context, budgetBytes) => {
      const built = await buildUrlContextGroup(
        refs as Array<{ url: string; label: string; index: number }>,
        { signal: context.signal, totalBudgetBytes: budgetBytes },
      )
      if (built === null) return null
      return { group: built.group, refCount: built.totals.refCount, bytes: built.totals.bytes, trimmed: built.totals.trimmed }
    },
  }
}

/** Typed tokens owned by other actors (`@url:`, `@agent:`, `@plugin:`,
 *  `@jira:…`) share the `@prefix:` shape and must never be read as a path.
 *  A Windows drive prefix (`@C:/…`) is the one `letter:` case that IS a path. */
const OTHER_CONSUMER_PREFIX = /^@[a-z][a-z0-9-]{0,15}:/u
const DRIVE_LETTER_PREFIX = /^@[A-Za-z]:\//u

/** Ranged file refs: `@src/a.ts#L10-L20`. Only the RANGED form produces
 *  payload; a plain `@file` stays a pointer the model opens itself. `rootsOf`
 *  answers the session's known roots — `[cwd, ...add-dirs]` — so a file in an
 *  added directory or a worktree's main checkout is readable, while a path
 *  outside all of them still fails open. */
function fileFamily(rootsOf: ((sessionId: string) => readonly string[] | undefined) | undefined): PayloadFamily {
  return {
    id: 'file',
    weight: 2,
    mayMatch: (text) => text.includes('#L'),
    collect: (text) => collectFileRanges(text),
    build: async (refs, context, budgetBytes) => {
      const built = await buildFileRangeContextGroup(refs as FileRangeRef[], rootsOf?.(context.targetId), {
        signal: context.signal,
        totalBudgetBytes: budgetBytes,
      })
      return { group: built.group, refCount: built.totals.refCount, bytes: built.totals.bytes, trimmed: built.totals.trimmed }
    },
  }
}

function collectFileRanges(text: string): Array<{ index: number; ref: unknown }> {
  const out: Array<{ index: number; ref: FileRangeRef }> = []
  const seen = new Set<string>()
  for (const match of text.matchAll(MENTION_PATTERN_G)) {
    if (out.length >= MENTION_REF_LIMIT) break
    const token = match[0]
    if (OTHER_CONSUMER_PREFIX.test(token) && !DRIVE_LETTER_PREFIX.test(token)) continue
    const parsed = parseFileMention(token)
    if (parsed === null || parsed.range === undefined) continue
    // Same file + same span cited twice is ONE payload. `out` only holds unique
    // refs, so the quota check above can never be spent by a repeat and starve
    // a different file. `./a.ts` and `a.ts` name the same workspace file: leading
    // `./` is stripped for the KEY only — the ref keeps the path the user wrote,
    // which is what a click opens.
    const key = `${parsed.path.replace(/^(?:\.\/)+/u, '')}#L${parsed.range.start}-${parsed.range.end}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      index: match.index,
      ref: { index: match.index, token, path: parsed.path, dir: parsed.dir, range: parsed.range },
    })
  }
  return out
}

/** The ordered registry. Adding a source means adding one entry here.
 *  `rootsOf` gives the file family the session's known roots (`[cwd,
 *  ...additionalDirectories]`, plus the worktree's main checkout); relative
 *  paths resolve against its first entry. Without it, ranged file refs degrade
 *  to `unavailable`. */
export interface PayloadFamilyOptions {
  rootsOf?: (sessionId: string) => readonly string[] | undefined
}

export function payloadFamilies(options: PayloadFamilyOptions = {}): PayloadFamily[] {
  return [sessionFamily(), urlFamily(), fileFamily(options.rootsOf)]
}

export interface ComposeMentionOptions {
  families: readonly PayloadFamily[]
  /** Text scanned for payload refs — AFTER action rewriting. */
  text: string
  context: MentionPipelineContext
  /** Actions already applied to the message (directives only, no reads). */
  actions?: readonly ActionMention[]
  /** Phase 7.7: the capability block for `@plugin:` actions. The rewrite
   *  consumed those tokens, so no payload family can collect them; the host
   *  describes the plugins from its own marketplace store instead, and the
   *  group renders directly after `Requested actions`. Fail-open: a throwing
   *  resolver drops the block, the directives and every payload still ship. */
  describePlugins?: (names: readonly string[]) => Promise<ContextGroup | null>
  limit?: number
  maxBytes?: number
}

/**
 * Compose the ONE envelope for a message, or null when there is nothing to say.
 *
 * Ref cap: collected across families and sliced by DOCUMENT ORDER, so the
 * earliest mention wins regardless of family (spec §6). Group order: registry
 * order (session then links), not mention order — matching the section layout
 * the card and docs describe.
 *
 * Fail-open: each family's build is isolated; a throwing family is dropped and
 * logged, the rest of the envelope still ships. A resolver bug never fails a
 * send.
 *
 * Tight ceilings reserve a share per surviving family (see `weight`): below the
 * full ceiling, first-come alone would let a big session excerpt starve a file
 * or plugin ref into `unavailable`. Each family still gets whatever earlier
 * families left unused, so reservation never wastes room.
 */
export async function composeMentionContext(options: ComposeMentionOptions): Promise<string | null> {
  const { families, text, context } = options
  const limit = options.limit ?? MENTION_REF_LIMIT
  const ceiling = options.maxBytes ?? MENTION_CONTEXT_MAX_BYTES
  const actions = options.actions ?? []
  const actionGroup = buildActionContextGroup(actions)
  // Plugin capability block (phase 7.7): derived from the directive list, not
  // from the text — the rewrite already consumed the tokens. Resolved here so
  // its bytes are priced before any family claims the ceiling, and rendered
  // right after the actions it explains.
  const pluginNames = actions.filter((action) => action.kind === 'plugin').map((action) => action.name)
  let descriptorGroup: ContextGroup | null = null
  if (pluginNames.length > 0 && options.describePlugins !== undefined) {
    try {
      descriptorGroup = await options.describePlugins(pluginNames)
    } catch (err) {
      // Fail-open: the directive line still says what the user asked for.
      log.warn(`plugin descriptors failed, sending without them: ${String(err)}`)
    }
  }
  // Inert material is prose (spec §13.6): a token the user quoted, or one
  // inside a fenced code block they pasted, is not a reference request.
  // Computed once per message, not per family.
  const inert = messageInertRegions(text)

  const collected: Array<{ family: PayloadFamily; index: number; ref: unknown }> = []
  for (const family of families) {
    if (!family.mayMatch(text)) continue
    for (const hit of family.collect(text, context)) {
      // The token is never split by an inert boundary — a mention cannot contain
      // a line break and a span covers the whole line — so its start offset is
      // enough to decide.
      if (insideInertRegion(inert, hit.index)) continue
      collected.push({ family, index: hit.index, ref: hit.ref })
    }
  }
  const survivors = collected.sort((a, b) => a.index - b.index).slice(0, limit)
  if (survivors.length === 0 && actionGroup === null && descriptorGroup === null) return null

  const groups: ContextGroup[] = []
  let bytes = contextGroupBytes(actionGroup) + contextGroupBytes(descriptorGroup)
  let refCount = 0
  let trimmed = false
  if (actionGroup !== null) groups.push(actionGroup)
  if (descriptorGroup !== null && descriptorGroup.refs.length > 0) groups.push(descriptorGroup)

  const active = families.filter((family) => survivors.some((hit) => hit.family === family))
  // Shares are computed once, off the room left after the action/directive
  // groups (and the plugin descriptors they carry). At the full
  // ceiling reservation is off: there is room for everything, and capping the
  // first family would only change long-standing behaviour.
  const shares = new Map<PayloadFamily, { own: number; later: number }>()
  if (ceiling < MENTION_CONTEXT_MAX_BYTES && active.length > 1) {
    const room = Math.max(0, ceiling - bytes)
    const weights = active.map((family) => Math.max(1, family.weight ?? 1))
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
    const own = weights.map((weight) => Math.floor((room * weight) / totalWeight))
    for (let i = 0; i < active.length; i++) {
      shares.set(active[i]!, { own: own[i]!, later: own.slice(i + 1).reduce((sum, n) => sum + n, 0) })
    }
  }

  for (const family of families) {
    const refs = survivors.filter((hit) => hit.family === family).map((hit) => hit.ref)
    if (refs.length === 0) continue
    const remaining = Math.max(0, ceiling - bytes)
    const share = shares.get(family)
    const allowance = share === undefined
      ? remaining
      // Own share guaranteed; anything earlier families left behind is fair game.
      : Math.min(remaining, Math.max(share.own, remaining - share.later))
    try {
      const built = await family.build(refs, context, allowance)
      if (built === null) continue
      groups.push(built.group)
      refCount += built.refCount
      bytes += built.bytes
      trimmed ||= built.trimmed
    } catch (err) {
      log.warn(`family "${family.id}" failed, sending without it: ${String(err)}`)
    }
  }

  if (groups.length === 0) return null
  return renderMentionContext(groups, { refCount, bytes, trimmed, actions: actions.length })
}

/** Cheap pre-check for action tokens; avoids building catalogs (a skills FS
 *  scan) for the common send. */
export function mayContainActionMention(text: string): boolean {
  return text.includes('@agent:') || text.includes('@plugin:') || text.includes('$')
}

/** Rewrite action tokens in a content array. Each (kind, name) applies once
 *  across the whole message and the cap is global, so a draft cannot compose an
 *  unbounded directive preamble. Only text blocks are touched; image/file
 *  blocks pass through in order. */
export function rewriteActionBlocks(
  blocks: ScheduledSendContentBlock[],
  catalogs: ActionCatalogs,
): { blocks: ScheduledSendContentBlock[]; applied: ActionMention[] } {
  const applied: ActionMention[] = []
  const seen = new Set<string>()
  const rewrittenBlocks = blocks.map((block) => {
    if (block.type !== 'text' || applied.length >= ACTION_MENTION_LIMIT) return block
    const rewritten = rewriteActionMentions(block.text, catalogs, {
      limit: ACTION_MENTION_LIMIT - applied.length,
      exclude: seen,
    })
    for (const action of rewritten.applied) {
      seen.add(`${action.kind}:${action.name}`)
      applied.push(action)
    }
    return { ...block, text: rewritten.text }
  })
  return { blocks: rewrittenBlocks, applied }
}

/** Rewrite action tokens in a plain text body. */
export function rewriteActionText(
  text: string,
  catalogs: ActionCatalogs,
): { text: string; applied: ActionMention[] } {
  return rewriteActionMentions(text, catalogs)
}
