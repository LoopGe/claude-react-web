// Compact summary generator — the LLM summarisation behind
// SessionManager.compact().
//
// Shares the transcript-extraction machinery with recap.ts (extractHistory /
// buildTranscript) but uses a compact-appropriate system prompt: instead of a
// "what was I doing" recap for a returning user, the summary must be a
// drop-in continuation seed — everything the fresh session needs to keep
// working (decisions, constraints, open questions, file names, the immediate
// next step). The summary is later seeded into the new session as a
// `shouldQuery:false` user message (merged into the next real user turn), so
// it reads like the user restating where they are — not like a status report.

import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { UsageAuxReading } from '../shared/usage.js'
import { callAnthropicMessagesDetailed, isTruncatedStopReason, type AuxLlmTarget } from './anthropic-api.js'
import { createLogger } from './log.js'
import { extractHistory, buildTranscript } from './recap.js'

const log = createLogger('compact-summary')

/** Compact-summary output budget. 2048 was sized for a recap, but a hand-off
 *  summary is dense CJK prose and the reasoning models on these gateways
 *  spend part of the same budget on a thinking block before any text. A
 *  truncated summary becomes the model's whole post-compaction context, so
 *  the cap must leave room for the summary itself; truncation is still
 *  detected below and retried once with a doubled budget before failing open. */
const COMPACT_SUMMARY_MAX_TOKENS = 8192
const COMPACT_SUMMARY_RETRY_MAX_TOKENS = 16_384

const COMPACT_SYSTEM_PROMPT = `You are compressing a Claude Code conversation so it can continue in a fresh session. Write a compact hand-off summary the user (or a fresh model) can continue from directly. Preserve:
1. The high-level task and goal.
2. Decisions made and why (briefly).
3. Constraints, requirements, and open questions.
4. Concrete artifacts: file paths, function/component names, commands run.
5. The immediate next step, if one is apparent.

Write in dense prose, not bullet soup. Do NOT restate generic status ("we chatted about X"). Keep file paths, error messages, and code identifiers verbatim. When attachment blocks are present, preserve the upload id and name needed for later AttachmentRead calls, and state any hydration truncation or omission that limits what you actually saw. Omit anything the continuation cannot act on (greetings, sign-offs, ceremony). Start directly.`

/** CLI-parity instruction merge (research §13.3, `Ryt`): the user's `/compact`
 *  focus instructions come first, PreCompact exit-0 stdout appends after them
 *  with a single newline. An empty/absent side contributes nothing; neither
 *  side → undefined (no instructions section in the summary prompt). */
export function mergeCompactInstructions(user?: string, hook?: string): string | undefined {
  if (!hook) return user || undefined
  if (!user) return hook
  return `${user}\n${hook}`
}

export interface CompactSummaryOptions {
  /** Ordered hydrated handles/text and native image/document blocks. */
  attachmentContent?: readonly unknown[]
  /** Current effective session model, required only for native media. */
  effectiveModel?: string
  hasAttachments?: boolean
  hasNativeMedia?: boolean
  /** Caller-owned deadline for the round-trip. Without it the auxiliary
   *  caller's 30s default applies — the send-blocking native auto-compact
   *  keeps that short fail-open cap; user-invoked compact passes a longer one. */
  signal?: AbortSignal
  /** Custom compression instructions appended to the summarizer system prompt
   *  (RS §13.3): the user's `/compact` focus instructions merged with PreCompact
   *  exit-0 stdout via mergeCompactInstructions (hook stdout appends after the
   *  user text). Absent when neither side contributed instructions. */
  customInstructions?: string
  /** Optional auxiliary-usage sink (one reading per summarizer call). */
  onUsage?: (usage: UsageAuxReading, model: string) => void
}

/** Summarise a session's message history into a compact continuation seed.
 *  Returns an empty string when the history has no compressible content
 *  (e.g. no user/assistant turns) — the caller should then skip seeding and
 *  fall back to a plain clear. `target` (the session's profile credentials +
 *  its resolved model) comes from SessionManager.auxTargetFor. */
export async function summarizeForCompact(
  messages: SDKMessage[],
  target?: AuxLlmTarget,
  options?: CompactSummaryOptions,
): Promise<string> {
  const { lines, language } = extractHistory(messages)
  const attachments = options?.attachmentContent ?? []
  if (lines.length === 0 && attachments.length === 0) return ''

  if (!target?.authToken) {
    throw new Error("compact unavailable: the session's profile has no authToken configured. Set authToken in config.json.")
  }

  const transcript = buildTranscript(lines, language, {
    tailHint: language
      ? `\n\n---\nWrite the hand-off summary in ${language}.`
      : `\n\n---\nWrite the hand-off summary in the same language the user uses in their messages above.`,
  })
  const nativeMedia = options?.hasNativeMedia === true || attachments.some((block) => {
    const type = (block as { type?: unknown })?.type
    return type === 'image' || type === 'document'
  })
  const model = nativeMedia ? options?.effectiveModel : target.model
  if (!model) throw new Error('No model configured for compact summary and session has no model')

  // Custom compression instructions (RS §13.3) append to the compression
  // prompt — the caller merges the user's /compact focus text with PreCompact
  // exit-0 stdout (Ryt) before passing them in.
  const hookInstructions = options?.customInstructions?.trim()
  const system = hookInstructions
    ? `${COMPACT_SYSTEM_PROMPT}\n\nAdditional compression instructions:\n${hookInstructions}`
    : COMPACT_SYSTEM_PROMPT

  const request = {
    model,
    target,
    system,
    userContent: attachments.length > 0
      ? [{ type: 'text', text: transcript }, ...attachments]
      : transcript,
    temperature: 0,
    caller: 'compact-summary',
    signal: options?.signal,
    onUsage: options?.onUsage,
  }
  let result = await callAnthropicMessagesDetailed({ ...request, maxTokens: COMPACT_SUMMARY_MAX_TOKENS })
  if (isTruncatedStopReason(result.stopReason)) {
    // The summary replaces the model's entire history: a partial one is worse
    // than no compaction because it silently drops the tail the continuation
    // needs. Retry once with a doubled budget, then fail open so the caller
    // keeps the original history.
    log.warn(`compact summary truncated at ${result.stopReason}; retrying with ${COMPACT_SUMMARY_RETRY_MAX_TOKENS} max tokens`)
    result = await callAnthropicMessagesDetailed({ ...request, maxTokens: COMPACT_SUMMARY_RETRY_MAX_TOKENS })
    if (isTruncatedStopReason(result.stopReason)) {
      throw new Error(`compact summary still truncated at ${result.stopReason}; preserving the original history`)
    }
  }
  const text = result.text
  // Compact summaries are plain prose; collapse the same whitespace-trim
  // recap uses (no code fences / JSX fragments to strip here).
  const summary = text.replace(/\s{2,}/g, ' ').trim()
  if (!summary && attachments.length > 0) {
    throw new Error('empty compact summary for attachment input')
  }
  return summary
}
