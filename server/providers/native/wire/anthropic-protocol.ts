// The Anthropic Messages wire adapter (P1): neutral request → the Anthropic
// request shape, and execution through the existing retry/SSE streamer. All
// Anthropic-specific semantics live here: block projection (with cache
// breakpoints applied later by buildRequestBody), `input_schema` tool shape,
// thinking/effort/fast-mode gates inside buildRequestBody.
//
// This file is a boundary module under wire/** (exempt from the vocabulary
// neutrality scan). It imports the neutral projection and the Anthropic
// streamer; neither imports it back.

import { streamAnthropicMessages, type StreamRequest } from '../anthropic-stream.js'
import { projectNativeHistoryToWire } from './wire-projection.js'
import type {
  NativeStreamRequest,
  PreparedWireRequest,
  WirePrepareContext,
  WireProtocol,
  WireRuntime,
} from './protocol.js'

/** Neutral history projection + the Anthropic wire request shape. The prepared
 *  view's field set is exactly the historical session seam request (never add
 *  undefined-valued keys: pinned request assertions compare field sets). */
export async function prepareAnthropicRequest(
  req: NativeStreamRequest,
  ctx: WirePrepareContext,
): Promise<PreparedWireRequest> {
  const messages = await projectNativeHistoryToWire(req.messages, ctx.projection, req.signal)
  const appendMessages = req.appendMessages !== undefined
    ? await projectNativeHistoryToWire(req.appendMessages, ctx.projection, req.signal)
    : undefined
  return {
    model: req.model,
    system: req.system,
    tools: req.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.schema })),
    messages,
    ...(appendMessages !== undefined ? { appendMessages } : {}),
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(req.thinking !== undefined ? { thinking: req.thinking } : {}),
    ...(req.outputFormat !== undefined ? { outputFormat: req.outputFormat } : {}),
    capabilities: ctx.capabilities,
    signal: req.signal,
  }
}

/** Merge the session-resolved runtime facts into the full StreamRequest the
 *  retry streamer consumes. The per-request overrides (appendMessages,
 *  maxTokens, thinking) win over the session defaults; effort/fast-mode are
 *  runtime-only (the session strips them for forks). */
export function assembleAnthropicRequest(
  prepared: PreparedWireRequest,
  runtime: WireRuntime,
): StreamRequest {
  const { baseUrl, authToken } = runtime
  return {
    baseUrl,
    authToken,
    model: prepared.model,
    system: prepared.system,
    tools: prepared.tools,
    messages: prepared.messages,
    capabilities: prepared.capabilities,
    maxTokens: prepared.maxTokens ?? runtime.maxTokens,
    thinking: prepared.thinking ?? runtime.thinking,
    thinkingDisplay: runtime.thinkingDisplay,
    effort: runtime.effort,
    fastMode: runtime.fastMode,
    ...(prepared.appendMessages !== undefined ? { appendMessages: prepared.appendMessages } : {}),
    ...(prepared.outputFormat !== undefined ? { outputFormat: prepared.outputFormat } : {}),
    ...(runtime.supportsRestart ? { supportsRestart: true } : {}),
    ...(runtime.retryBudgetMs !== undefined ? { retryBudgetMs: runtime.retryBudgetMs } : {}),
    signal: prepared.signal,
  }
}

export const ANTHROPIC_PROTOCOL: WireProtocol = {
  id: 'anthropic',
  prepare: prepareAnthropicRequest,
  stream(prepared, runtime) {
    // Delegate to the exported streamer: the existing unit tests mock this
    // module binding and pin the assembled request field by field.
    return streamAnthropicMessages(assembleAnthropicRequest(prepared, runtime), runtime.onRetry)
  },
}