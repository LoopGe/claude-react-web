// NativePromptSuggestionService - turn-end prompt-suggestion snapshot,
// suppression gate, fire-and-forget suggestion fork, and abort/settle
// lifecycle for the native session.
//
// Extracted from native-session.ts as an independent lifecycle owner: the
// snapshot, abort controller and in-flight promise are shared by streamFor,
// pumpLoop, enqueue, interrupt and destroy, so one owner makes cancellation
// and bounded teardown explicit. The host supplies the fork stream, output
// push and usage accounting; this module never depends on NativeSession.

import { createLogger } from '../../log.js'
import { metrics } from '../../metrics.js'
import type { TurnResult } from './loop.js'
import type { RequestMessage } from './vocabulary/message.js'
import type { TokenUsage } from './vocabulary/types.js'
import type { NativeCoreFrame } from './vocabulary/live-frame.js'
import type { CanonicalEvent } from './canonical.js'
import type { NativeStreamRequest } from './wire/protocol.js'
import {
  SUGGESTION_MAX_TOKENS,
  SUGGESTION_PROMPT,
  suggestionSuppressionReason,
  type SuggestionSnapshot,
} from './prompt-suggestion.js'
import { parseSuggestionLines } from './prompt-suggestion-filter.js'
import { mergeCanonicalUsage } from './usage-merge.js'

const log = createLogger('native')

export interface PromptSuggestionHost {
  id: string
  enabled: boolean
  currentModel(): string
  assistantCount(): number
  lastAssistantMessage(): RequestMessage | undefined
  lastRoundUsage(): TokenUsage | null
  isSessionAborted(): boolean
  uuid(): string
  pushOutput(frame: NativeCoreFrame): void
  recordAuxUsage(usage: TokenUsage, model: string): void
  runFork(req: NativeStreamRequest): AsyncIterable<CanonicalEvent>
}

export class NativePromptSuggestionService {
  private snapshot: SuggestionSnapshot | null = null
  /** Abort controller for the in-flight turn-end suggestion fork. Replaced
   *  every time a new fork starts; aborted by new input, a new turn starting,
   *  interrupt, and destroy. Null when no fork is live. */
  private abortController: AbortController | null = null
  /** The in-flight suggestion fork's settlement promise (never rejects — the
   *  fork owns its failure contract). destroy awaits it under a bounded cap;
   *  the fork's finally clears it once settled. Null when no fork is live. */
  private inFlight: Promise<void> | null = null

  constructor(private readonly host: PromptSuggestionHost) {}

  /** Capture the neutral request snapshot for the turn-end suggestion fork
   *  (main-thread rounds only). */
  captureSnapshot(req: NativeStreamRequest): void {
    this.snapshot = {
      at: Date.now(),
      model: req.model,
      system: req.system,
      tools: req.tools,
      messages: [...req.messages],
    }
  }

  /** Turn-end prompt-suggestion orchestration (design §5–§7). Runs the
   *  suppression chain against the just-finished turn; on a pass, spawns ONE
   *  fire-and-forget fork that replays the captured request snapshot. Never
   *  blocks or errors the main turn — every outcome is silent bar the frame. */
  async maybeSuggestPrompt(turnResult: TurnResult | null): Promise<void> {
    const lastRoundUsage = this.host.lastRoundUsage()
    const reason = suggestionSuppressionReason({
      enabled: this.host.enabled,
      assistantCount: this.host.assistantCount(),
      turnIsError: turnResult === null || turnResult.isError,
      currentModel: this.host.currentModel(),
      snapshot: this.snapshot,
      lastRoundUsage,
      now: Date.now(),
    })
    if (reason !== null) {
      // The gate returns only 'cache_cold'; derive the sub-cause for the log
      // from the inputs it read (design §5 gate 8 cacheColdBy): no usage / zero
      // reads is missing evidence, a warm-but-old prefix is expiry.
      const coldBy = reason === 'cache_cold'
        ? ((lastRoundUsage?.cacheReadTokens ?? 0) === 0 ? 'no_evidence' : 'prefix_expired')
        : undefined
      log.debug(`[${this.host.id}] prompt suggestion suppressed: ${reason}${coldBy ? ` (cacheColdBy: ${coldBy})` : ''}`)
      metrics.count('native_prompt_suggestion_total', { outcome: 'suppressed', reason })
      return
    }
    // At most one suggestion per turn: abort any previous fork before starting.
    this.abort()
    if (this.host.isSessionAborted()) return
    const abort = new AbortController()
    this.abortController = abort
    // runSuggestion owns its failure contract (never rejects), so this
    // fire-and-forget assignment can never produce an unhandled rejection.
    this.inFlight = this.runSuggestion(abort.signal)
  }

  /** Abort the in-flight suggestion fork (new input, new turn, interrupt). */
  abort(): void {
    this.abortController?.abort()
  }

  /** Abort the fork and wait a bounded window for it to settle before
   *  teardown ends the output stream (CLI cH equivalent, <=30s). The cap timer
   *  is unref'd so a wedged fork can never keep the process alive. */
  async destroy(): Promise<void> {
    this.abort()
    const settle = this.inFlight
    if (!settle) return
    let timer: NodeJS.Timeout | undefined
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 30_000)
      timer.unref()
    })
    try {
      await Promise.race([settle, cap])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The suggestion fork: append the final assistant message + the SUGGESTION
   *  MODE prompt after the captured neutral prefix (protocol-agnostic — the
   *  host prepares it), stream ONE round, and emit up to three normalized +
   *  screened suggestions from the resulting lines. Reads only the snapshot —
   *  never live system/tools — and never touches history, the v3 log,
   *  read-state, or session usage. */
  private async runSuggestion(signal: AbortSignal): Promise<void> {
    // The gate proved the snapshot non-null and no await ran since, so this
    // synchronous read holds exactly the gated snapshot.
    const snap = this.snapshot!
    const startedAt = Date.now()
    // Auxiliary accounting: the fork's own request is billed even when a new
    // turn aborts it mid-stream, so usage observed before the abort counts.
    let forkUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
    let billed = false
    try {
      const last = this.host.lastAssistantMessage()
      if (last === undefined || last.role !== 'assistant') {
        log.debug(`[${this.host.id}] prompt suggestion skipped: last history message is not an assistant`)
        return
      }
      if (signal.aborted) return
      // Credentials are resolved by runSuggestionFork's production branch only
      // (the test seam bypasses them, exactly as streamFor bypasses the real
      // streamer).
      const req: NativeStreamRequest = {
        model: snap.model,
        system: snap.system,
        tools: snap.tools,
        messages: snap.messages,
        appendMessages: [last, { role: 'user', content: [{ type: 'text', text: SUGGESTION_PROMPT }] }],
        maxTokens: SUGGESTION_MAX_TOKENS,
        // The wire gate drops this field on a route that did not declare
        // thinking, so the intent can be stated unconditionally: a
        // non-thinking route gets no unexpected field, a thinking route gets
        // the short fork with thinking off. No effort/fastMode/temperature/
        // thinkingDisplay — prediction needs none of them.
        // Known limitation (design §11): always-on-thinking routes 400 on
        // thinking:disabled, and a deployment that declared `thinking: true`
        // for such a route hits it; the silent-failure contract below contains
        // it. A "thinking mode" wire-compat fact is a scheduled follow-up.
        thinking: { type: 'disabled' as const },
        signal,
      }
      // Collect text by block index; reasoning/tool deltas are ignored (the
      // fork never executes tools — single round, text only).
      const textByIndex = new Map<number, string>()
      for await (const ev of this.host.runFork(req)) {
        if (signal.aborted) return
        if (ev.kind === 'message_start' || ev.kind === 'message_end') {
          if (ev.kind === 'message_start') billed = true
          forkUsage = mergeCanonicalUsage(forkUsage, ev.usage)
        }
        if (ev.kind === 'block_start' && ev.block.type === 'text') textByIndex.set(ev.index, '')
        else if (ev.kind === 'block_delta' && ev.delta.type === 'text' && textByIndex.has(ev.index)) {
          textByIndex.set(ev.index, textByIndex.get(ev.index)! + ev.delta.text)
        }
      }
      if (signal.aborted) return
      // The fork answers one suggestion per line (up to three). Text blocks
      // are joined in block order, then the same normalize → screen pipeline
      // each single suggestion always took runs per line, with exact
      // duplicates dropped. No surviving line is silence, not a failure.
      const raw = [...textByIndex.keys()]
        .sort((a, b) => a - b)
        .map((index) => textByIndex.get(index)!)
        .join('\n')
      const suggestions = parseSuggestionLines(raw)
      if (suggestions.length === 0) {
        const reason = raw.trim().length === 0 ? 'empty' : 'screened'
        log.debug(`[${this.host.id}] prompt suggestion suppressed: ${reason}`)
        metrics.count('native_prompt_suggestion_total', { outcome: 'suppressed', reason })
        return
      }
      this.host.pushOutput({
        type: 'prompt/suggestion',
        suggestion: suggestions[0],
        // Optional on the wire so a one-line answer keeps the exact shape
        // older tabs already understand; the client derives [suggestion].
        ...(suggestions.length > 1 ? { suggestions } : {}),
        sessionId: this.host.id,
        uuid: this.host.uuid(),
        parentToolUseId: null,
      })
      metrics.count('native_prompt_suggestion_total', { outcome: 'generated' })
      // §8 parity: count + elapsed (from fork start) + the cacheRead evidence
      // that authorized this generation (the gate proved it non-zero).
      log.debug(`[${this.host.id}] prompt suggestion generated (count=${suggestions.length}, elapsed=${Date.now() - startedAt}ms, cacheRead=${this.host.lastRoundUsage()?.cacheReadTokens ?? 0})`)
    } catch (err) {
      if (signal.aborted) return // aborted → silent
      log.debug(`[${this.host.id}] prompt suggestion failed:`, err)
      metrics.count('native_prompt_suggestion_total', { outcome: 'failed', reason: 'error' })
    } finally {
      // Auxiliary usage: record whatever the request witnessed, aborted or
      // not (the upstream billed its input/cache before the abort landed).
      if (billed) this.host.recordAuxUsage(forkUsage, snap.model)
      // Clear only if this fork still owns the slot — a newer turn may have
      // already replaced it while this one was settling.
      if (this.abortController?.signal === signal) {
        this.abortController = null
        this.inFlight = null
      }
    }
  }
}
