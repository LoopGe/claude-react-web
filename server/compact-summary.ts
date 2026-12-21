// Compact summary generator — the LLM summarisation behind
// SessionManager.compact() and the in-place auto/manual compaction flow.
//
// The summary is a structured checkpoint the fresh model continues from, not
// a status report: fixed Markdown sections (Objective / Requirements /
// Decisions / Work State / Next Move / Relevant Files / Important Context),
// updated in place when a previous checkpoint exists. The transcript comes
// from `compact-text.ts` (tool calls/results/errors preserved, graded
// clipping) instead of the recap extractor so exact paths, commands and error
// strings survive compaction.
//
// Failure discipline: a truncated summary is retried once with a doubled
// budget; a reply that ignores the template gets one NUDGE retry; anything
// still unusable throws so callers fail open and keep the original history.

import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { UsageAuxReading } from '../shared/usage.js'
import {
  callAnthropicMessagesDetailed,
  isTruncatedStopReason,
  type AuxLlmTarget,
  type CallOptions,
} from './anthropic-api.js'
import { createLogger } from './log.js'
import { buildCompactTranscript } from './compact-text.js'

const log = createLogger('compact-summary')

/** Compact-summary output budget. A truncated summary becomes the model's
 *  whole post-compaction context, so the cap must leave room for the summary
 *  (and reasoning blocks on gateways that spend from the same budget);
 *  truncation is detected below and retried once with a doubled budget before
 *  failing open. */
const COMPACT_SUMMARY_MAX_TOKENS = 8192
const COMPACT_SUMMARY_RETRY_MAX_TOKENS = 16_384

/** Top-level section headings a summary must contain at least one of. */
const COMPACT_TEMPLATE_HEADINGS = [
  '## Objective',
  '## Requirements',
  '## Decisions',
  '## Work State',
  '## Next Move',
  '## Relevant Files',
  '## Important Context',
] as const

const SUMMARY_TEMPLATE = `<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Requirements
- [constraints, preferences, requirements, and scope boundaries stated by the user, or "(none)"]

## Decisions
- [decisions already made and why, or "(none)"]

## Work State
Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.
### Completed
- [goals that have been completed; otherwise "(none)"]

### Active
- [goals currently being worked on; otherwise "(none)"]

### Blocked
- [anything blocking progress, and why; otherwise "(none)"]

## Next Move
1. [ordered list of next actions, or "(none)"]

## Relevant Files
List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write "(none)".
- \`[file or directory path]\`: [brief reason it matters]

## Important Context
- [facts the next agent cannot continue without and cannot easily find on its own; or "(none)"]
</template>`

const SUMMARY_RULES = `Rules:
- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.
- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.
- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved. Preserve exact wording when carrying one forward.
- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.
- When attachment blocks are present, preserve the upload id and name needed for later AttachmentRead calls, and state any hydration truncation or omission that limits what you actually saw.
- Do not mention the summary process or that context was compacted.`

const SHARED_PROMPT = [
  'Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and environment details. The next agent receives current versions of all of these separately.',
  SUMMARY_TEMPLATE,
  SUMMARY_RULES,
  'Do not continue the task or call tools.',
  'Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.',
]

const SUMMARY_HEADER = 'You are compressing a conversation into a structured summary that will be given to another agent to resume the work. You MUST use this format for your response (you may omit sections that are not applicable). Do not include the <template> tags in your response.'

const BASE_PROMPT = [SUMMARY_HEADER, ...SHARED_PROMPT].join('\n\n')

const UPDATE_PROMPT = [
  SUMMARY_HEADER,
  'Update the existing checkpoint in the conversation above into one consolidated summary.',
  'Newer history always takes precedence over the existing checkpoint. Preserve previous information unless newer history clearly contradicts, supersedes, resolves, or makes it stale. If something is no longer relevant to continuing the work, you may remove it.',
  'Incorporate newer requirements, decisions, progress, and context. Reconcile Work State and Next Move: move completed work out of Active, remove resolved blockers and answered questions, and preserve unresolved or pending work.',
  'Return only the updated Markdown sections. Do not reproduce the <summary> or <recent-context> wrapper tags from the previous checkpoint.',
  ...SHARED_PROMPT,
].join('\n\n')

const NUDGE =
  'The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template.'

/** True when a reply contains at least one required top-level section heading. */
function hasCompactTemplateHeadings(text: string): boolean {
  const headings = new Set<string>(COMPACT_TEMPLATE_HEADINGS)
  return text.split('\n').some((line) => headings.has(line.trim()))
}

/** Structured summaries keep their Markdown newlines: trim trailing spaces and
 *  collapse runs of blank lines, never flatten whitespace into prose. */
function normalizeSummary(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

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
 *  (e.g. no user/assistant turns and no attachments) — the caller should then
 *  skip seeding and fall back to a plain clear. `target` (the session's
 *  profile credentials + its resolved model) comes from
 *  SessionManager.auxTargetFor. */
export async function summarizeForCompact(
  messages: SDKMessage[],
  target?: AuxLlmTarget,
  options?: CompactSummaryOptions,
): Promise<string> {
  const transcript = buildCompactTranscript(messages)
  const attachments = options?.attachmentContent ?? []
  if (transcript.empty && attachments.length === 0) return ''

  if (!target?.authToken) {
    throw new Error("compact unavailable: the session's profile has no authToken configured. Set authToken in config.json.")
  }

  const tailHint = transcript.language
    ? `\n\n---\nWrite the summary in ${transcript.language}.`
    : '\n\n---\nWrite the summary in the same language the user uses in their messages above.'
  const body = `${transcript.transcript}${tailHint}`
  const nativeMedia = options?.hasNativeMedia === true || attachments.some((block) => {
    const type = (block as { type?: unknown })?.type
    return type === 'image' || type === 'document'
  })
  const model = nativeMedia ? options?.effectiveModel : target.model
  if (!model) throw new Error('No model configured for compact summary and session has no model')

  // Custom compression instructions append to the compression prompt — the
  // caller merges the user's /compact focus text with PreCompact exit-0 stdout
  // (Ryt) before passing them in.
  const hookInstructions = options?.customInstructions?.trim()
  const basePrompt = transcript.hasPreviousSummary ? UPDATE_PROMPT : BASE_PROMPT
  const system = hookInstructions
    ? `${basePrompt}\n\nAdditional compression instructions:\n${hookInstructions}`
    : basePrompt

  const userContent = attachments.length > 0
    ? [{ type: 'text', text: body }, ...attachments]
    : body

  const baseRequest: Omit<CallOptions, 'userContent' | 'messages' | 'maxTokens'> = {
    model,
    target,
    system,
    temperature: 0,
    caller: 'compact-summary',
    signal: options?.signal,
    onUsage: options?.onUsage,
  }

  /** One request with the truncation retry ladder (8192 → 16384 → throw). */
  const invoke = async (
    payload: Pick<CallOptions, 'userContent' | 'messages'>,
    maxTokens: number,
  ) => {
    let result = await callAnthropicMessagesDetailed({ ...baseRequest, ...payload, maxTokens })
    if (isTruncatedStopReason(result.stopReason) && maxTokens < COMPACT_SUMMARY_RETRY_MAX_TOKENS) {
      log.warn(`compact summary truncated at ${result.stopReason}; retrying with ${COMPACT_SUMMARY_RETRY_MAX_TOKENS} max tokens`)
      result = await callAnthropicMessagesDetailed({ ...baseRequest, ...payload, maxTokens: COMPACT_SUMMARY_RETRY_MAX_TOKENS })
    }
    if (isTruncatedStopReason(result.stopReason)) {
      throw new Error(`compact summary still truncated at ${result.stopReason}; preserving the original history`)
    }
    return result
  }

  const first = await invoke({ userContent }, COMPACT_SUMMARY_MAX_TOKENS)
  let summary = normalizeSummary(first.text)
  if (!hasCompactTemplateHeadings(summary)) {
    log.warn('compact summary did not match the required template; sending one nudge reminder')
    const retry = await invoke(
      {
        messages: [
          { role: 'user', content: userContent },
          { role: 'assistant', content: first.text },
          { role: 'user', content: NUDGE },
        ],
      },
      COMPACT_SUMMARY_MAX_TOKENS,
    )
    summary = normalizeSummary(retry.text)
    if (!hasCompactTemplateHeadings(summary)) {
      throw new Error(
        summary
          ? 'compact summary did not match the required template; preserving the original history'
          : 'compact produced an empty summary; preserving the original history',
      )
    }
  }

  if (!summary && attachments.length > 0) {
    throw new Error('empty compact summary for attachment input')
  }
  return summary
}
