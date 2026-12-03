// Plugin-contributed mention sources, server side.
//
// Each declared source becomes one `PayloadFamily`: a cheap text scan for its
// prefix, then a plugin RPC for the resolved text. The contract lives in
// docs/superpowers/specs/2026-12-02-plugin-mention-sources-contract.md.
//
// Fail-open is the whole point: one slow/broken plugin must never delay or
// fail a send. Every ref resolves inside its own try, ends up as an
// `unavailable` note, and the envelope ships without it.

import {
  collectPluginMentionRefs,
  MENTION_SOURCE_LIMITS,
  sanitizeMentionCandidates,
  type PluginMentionCandidate,
  type PluginMentionSourceContribution,
  type PluginMentionResolveResult,
} from '../shared/app-plugins/mention-sources.js'
import type { MentionsCandidatesParams, MentionsResolveParams } from '../shared/app-plugins/rpc-protocol.js'
import { escapeUntrusted, fitLines, utf8Bytes, type ContextGroup } from './mention-context.js'
import { resolveHostText } from '../shared/app-plugins/localized-text.js'
import type { FamilyBuild, MentionPipelineContext, PayloadFamily } from './mention-pipeline.js'

/** Per-ref and per-message excerpt caps for plugin text (contract §2). */
export const PLUGIN_MENTION_REF_MAX_BYTES = MENTION_SOURCE_LIMITS.textBytes
export const PLUGIN_MENTION_TOTAL_MAX_BYTES = 32 * 1024
/** Error notes are diagnostics, not content. */
const ERROR_NOTE_MAX_CHARS = 160

export interface PluginMentionSourceRef extends PluginMentionSourceContribution {
  pluginId: string
}

/** The narrow slice of AppPluginManager this module needs (fake-able in tests). */
export interface PluginMentionHost {
  sources(): PluginMentionSourceRef[]
  candidates(pluginId: string, params: MentionsCandidatesParams, signal?: AbortSignal): Promise<unknown>
  resolve(pluginId: string, params: MentionsResolveParams, signal?: AbortSignal): Promise<unknown>
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/\s+/gu, ' ').trim().slice(0, ERROR_NOTE_MAX_CHARS) || 'plugin resolve failed'
}

/** Validate a `mentions.resolve` result. Null means "nothing usable": the
 *  token stays literal in the draft, the ref is marked unavailable. */
export function sanitizeMentionResolved(raw: unknown): PluginMentionResolveResult | null {
  if (!raw || typeof raw !== 'object') return null
  const { title, text } = raw as { title?: unknown; text?: unknown }
  if (typeof text !== 'string' || text.trim() === '') return null
  return {
    ...(typeof title === 'string' && title.trim() !== ''
      ? { title: title.trim().slice(0, MENTION_SOURCE_LIMITS.titleMax) }
      : {}),
    text,
  }
}

/** One family per source. The registry order for these is the source's
 *  `order` (the host passes them already ordered), which is also the envelope
 *  section order and budget order. */
export function pluginMentionFamilies(
  sources: readonly PluginMentionSourceRef[],
  host: PluginMentionHost,
): PayloadFamily[] {
  return sources.map((source) => ({
    id: `plugin:${source.id}`,
    weight: 2,
    mayMatch: (text) => text.includes(`@${source.prefix}`),
    collect: (text) =>
      collectPluginMentionRefs(text, source.prefix).map((ref) => ({ index: ref.index, ref })),
    build: async (refs, context, budgetBytes) => buildPluginGroup(source, host, refs, context, budgetBytes),
  }))
}

interface RankedRef {
  id: string
  token: string
}

async function buildPluginGroup(
  source: PluginMentionSourceRef,
  host: PluginMentionHost,
  refs: readonly unknown[],
  context: MentionPipelineContext,
  budgetBytes: number,
): Promise<FamilyBuild | null> {
  const ranked = refs as RankedRef[]
  if (ranked.length === 0) return null
  const { signal } = context
  const budget = Math.max(0, Math.min(PLUGIN_MENTION_TOTAL_MAX_BYTES, budgetBytes))
  const snapshots: ContextGroup['refs'] = []
  let total = 0
  let trimmed = false

  for (const ref of ranked) {
    const base = { label: ref.id, detail: `plugin ${escapeUntrusted(resolveHostText(source.title))}`, lines: [] as string[], note: null as string | null, unavailable: null as string | null }
    if (signal.aborted) {
      snapshots.push({ ...base, unavailable: 'request aborted' })
      continue
    }
    let resolved: PluginMentionResolveResult | null = null
    try {
      const raw = await host.resolve(
        source.pluginId,
        { sourceId: source.id, id: ref.id, token: ref.token, sessionId: context.targetId },
        signal,
      )
      resolved = sanitizeMentionResolved(raw)
    } catch (err) {
      snapshots.push({ ...base, unavailable: describeError(err) })
      continue
    }
    if (resolved === null) {
      snapshots.push({ ...base, unavailable: 'source returned no text' })
      continue
    }
    const label = resolved.title ?? ref.id
    const escaped = escapeUntrusted(resolved.text)
    const remaining = budget - total
    if (remaining <= 0) {
      // First mention wins the budget, like every other family.
      snapshots.push({ ...base, label, unavailable: 'message budget exhausted by earlier references' })
      trimmed = true
      continue
    }
    const kept = fitLines(escaped, Math.min(PLUGIN_MENTION_REF_MAX_BYTES, remaining))
    if (kept.lines.length === 0) {
      snapshots.push({ ...base, label, unavailable: 'no excerpt fit the size budget' })
      trimmed = true
      continue
    }
    const bytes = utf8Bytes(kept.lines.join('\n'))
    total += bytes
    trimmed ||= kept.truncated
    snapshots.push({
      ...base,
      label,
      lines: kept.lines,
      note: kept.truncated ? `excerpt truncated to ${remaining} bytes` : null,
    })
  }

  return {
    group: { heading: resolveHostText(source.title), refs: snapshots },
    refCount: ranked.length,
    bytes: total,
    trimmed,
  }
}

/** Candidate query for one source, validated and capped. Throws on a plugin
 *  failure — the route decides what a broken source looks like (an empty
 *  list: the menu is an affordance, never an error state). */
export async function fetchMentionCandidates(
  host: PluginMentionHost,
  source: PluginMentionSourceRef,
  query: string,
  opts: { signal?: AbortSignal; limit?: number; sessionId?: string } = {},
): Promise<PluginMentionCandidate[]> {
  const limit = Math.min(MENTION_SOURCE_LIMITS.items, Math.max(1, opts.limit ?? MENTION_SOURCE_LIMITS.items))
  const raw = await host.candidates(
    source.pluginId,
    {
      sourceId: source.id,
      query: query.slice(0, MENTION_SOURCE_LIMITS.queryMax),
      limit,
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
    },
    opts.signal,
  )
  return sanitizeMentionCandidates(raw, limit)
}
