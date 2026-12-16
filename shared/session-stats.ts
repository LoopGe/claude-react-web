/**
 * Wire shape for one session's whole-log statistics (`GET /sessions/:id/stats`
 * and the `session-stats` WS frame).
 *
 * The figures fold the complete durable native log (not the paged transcript
 * window), so paging and compaction never change them. Counts and wall times
 * cover the MAIN thread only; token usage accumulates every settled assistant
 * message (sidechain rounds included) to match the UsagePanel billing totals.
 * Every field is 0 until its first contributing event, and timing fields stay
 * 0 for logs written before timing was persisted (clients hide those rows).
 */

/** Four disjoint provider-reported token buckets, accumulated whole-log. */
export interface SessionTokenUsage {
  /** Uncached prompt input (Anthropic `input_tokens`). */
  uncachedInputTokens: number
  /** Completion tokens (reasoning included — the provider counts them here). */
  outputTokens: number
  /** Prompt tokens served from cache (`cache_read_input_tokens`). */
  cacheReadTokens: number
  /** Prompt tokens written to cache (`cache_creation_input_tokens`). */
  cacheWriteTokens: number
}

/** Whole-log conversation counts, wall times, and token usage. */
export interface SessionStats {
  /** Main-thread turns carrying at least one settled step (in-flight turns included). */
  turns: number
  /** Main-thread settled model rounds (`assistant/message` events). */
  steps: number
  /** Summed model wall time (request issued → message settled), ms. */
  llmMs: number
  /** Summed tool execution wall time over executed calls, ms. */
  toolMs: number
  /** Summed time-to-first-token over `ttftSteps`, ms. */
  ttftMs: number
  /** Steps carrying a recorded first token. */
  ttftSteps: number
  /** Summed decode wall time (first token → message settled) over the steps
   *  that also report output tokens, ms. */
  decodeMs: number
  /** Summed output tokens over the same decode-timed steps. */
  decodeTokens: number
  usage: SessionTokenUsage
}