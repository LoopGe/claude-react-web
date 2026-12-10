// Per-session accounting for auxiliary (non-main-conversation) LLM calls.
//
// Every auxiliary round-trip — recap, prompt suggestions, titles, memory
// recall, web fetch, hooks, dream, compact summaries, commit messages,
// classifier verdicts, plugin AI — records its observed token usage here,
// keyed by (session, caller). The /usage route merges the snapshot next to
// the provider's MAIN-conversation model totals so the two never double-count
// the same request (the suggestion fork replays the main prefix; that cache
// read belongs to the auxiliary bucket, not the conversation).
//
// Deliberately in-memory: the Usage tab only serves live sessions, and the
// counters restart with the process. The main per-model totals are rebuilt
// from the durable session log on resume; auxiliary counters are not (a
// durable aux event would be a separate decision, see the owning agent note).

import type { UsageAuxCaller, UsageAuxEntry, UsageAuxReading } from '../shared/usage.js'

const MODEL_CAP = 8

interface MutableEntry {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  sawCacheRead: boolean
  sawCacheCreate: boolean
  models: string[]
}

function emptyEntry(): MutableEntry {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    sawCacheRead: false,
    sawCacheCreate: false,
    models: [],
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** One tracker per SessionManager (never module-global): tests and multiple
 *  managers stay isolated, and the owner decides when a session's entries
 *  are dropped. */
export class AuxUsageTracker {
  private readonly sessions = new Map<string, Map<UsageAuxCaller, MutableEntry>>()

  /** Fold one observed reading into (session, caller). `calls` counts model
   *  requests: multi-round runners (agent hooks, dream) pass their round
   *  count for one logical invocation. */
  record(
    sessionId: string,
    caller: UsageAuxCaller,
    usage: UsageAuxReading,
    model?: string,
    calls = 1,
  ): void {
    if (calls <= 0) return
    let byCaller = this.sessions.get(sessionId)
    if (!byCaller) {
      byCaller = new Map()
      this.sessions.set(sessionId, byCaller)
    }
    let entry = byCaller.get(caller)
    if (!entry) {
      entry = emptyEntry()
      byCaller.set(caller, entry)
    }
    entry.calls += calls
    entry.inputTokens += count(usage.inputTokens)
    entry.outputTokens += count(usage.outputTokens)
    if (typeof usage.cacheReadInputTokens === 'number' && Number.isFinite(usage.cacheReadInputTokens)) {
      entry.cacheReadInputTokens += usage.cacheReadInputTokens
      entry.sawCacheRead = true
    }
    if (typeof usage.cacheCreationInputTokens === 'number' && Number.isFinite(usage.cacheCreationInputTokens)) {
      entry.cacheCreationInputTokens += usage.cacheCreationInputTokens
      entry.sawCacheCreate = true
    }
    if (model && !entry.models.includes(model) && entry.models.length < MODEL_CAP) {
      entry.models.push(model)
    }
  }

  /** Snapshot for the wire. Returns only callers that actually ran. Cache
   *  fields stay absent until one reading carried them (absence = unknown,
   *  never a measured zero). */
  snapshot(sessionId: string): Partial<Record<UsageAuxCaller, UsageAuxEntry>> {
    const byCaller = this.sessions.get(sessionId)
    if (!byCaller) return {}
    const out: Partial<Record<UsageAuxCaller, UsageAuxEntry>> = {}
    for (const [caller, entry] of byCaller) {
      if (entry.calls <= 0) continue
      out[caller] = {
        calls: entry.calls,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        ...(entry.sawCacheRead ? { cacheReadInputTokens: entry.cacheReadInputTokens } : {}),
        ...(entry.sawCacheCreate ? { cacheCreationInputTokens: entry.cacheCreationInputTokens } : {}),
        ...(entry.models.length > 0 ? { models: [...entry.models] } : {}),
      }
    }
    return out
  }

  /** Drop a session's counters (delete / clear). Ordinary hibernate keeps
   *  them: the session lives on and resumes with its main totals restored. */
  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}