// The wire-protocol seam (P1): the neutral request the agent loop produces,
// the prepared wire request a protocol adapter hands the test seam, and the
// runtime facts the SESSION resolves. One adapter per protocol dialect
// (P1: anthropic); the loop and every nested runner speak only the neutral
// types below.
//
// This module sits under wire/** — the boundary directory the vocabulary
// neutrality pin exempts from the core purity scan. It imports neutral
// vocabulary/tool types plus shared capability/intent types, never host
// vocabulary and never a concrete protocol's request shape.

import type { EffortLevel, ModelCapabilities } from '../../../../shared/model-capability.js'
import type { ProviderProtocol } from '../../../../shared/profile.js'
import type { ThinkingDisplay, ThinkingSetting } from '../../../../shared/session-info.js'
import type { NativeProjectionOptions } from '../attachment-projection.js'
import type { CanonicalEvent } from '../canonical.js'
import type { ToolDef } from '../tools/types.js'
import type { RequestMessage } from '../vocabulary/message.js'

/** The protocol dialects the native provider can speak (the shared profile
 *  union: 'anthropic' | 'openai-chat'). */
export type WireProtocolId = ProviderProtocol

/** Structured-output constraint for one request (the prompt hook's verdict
 *  json_schema). Wire form is protocol-specific: Anthropic rides
 *  `output_config.format`; the intent is neutral. */
export interface RequestOutputFormat {
  type: 'json_schema'
  schema: Record<string, unknown>
}

/** The neutral per-round request the loop (and every nested runner) produces.
 *  No endpoint, no credentials, no model-route facts — those are session
 *  concerns resolved at the seam. */
export interface WireStreamRequest {
  model: string
  system: string
  tools: ToolDef[]
  messages: RequestMessage[]
  /** Per-request overrides (hook verdict rounds). Absent on main-turn rounds,
   *  which therefore keep the session's live thinking config. */
  thinking?: ThinkingSetting
  outputFormat?: RequestOutputFormat
  signal: AbortSignal
}

/** The session-internal request: the neutral request plus the nested-fork
 *  overrides the session resolves. `forkProfile` never reaches the prepared
 *  wire view — it only strips session effort/fast-mode defaults. */
export interface NativeStreamRequest extends WireStreamRequest {
  /** A tail appended AFTER the protocol's cache breakpoints, verbatim: a
   *  breakpoint here would cache-write ephemeral fork content. */
  appendMessages?: RequestMessage[]
  /** Per-request output cap override (forks / one-shot runs). */
  maxTokens?: number
  /** Fork profile: strips the session's effort and fast-mode intent. */
  forkProfile?: boolean
}

/** The prepared wire view a protocol adapter hands the test seam. Its field
 *  set is exactly the historical seam request so pinned wire assertions stay
 *  valid; optional fields are only present when set. */
export interface PreparedWireRequest {
  model: string
  system: string
  /** Wire tool definitions (Anthropic: `{name, description, input_schema}`). */
  tools: unknown[]
  /** Wire messages (Anthropic: content-block form). */
  messages: unknown[]
  appendMessages?: unknown[]
  maxTokens?: number
  thinking?: ThinkingSetting
  outputFormat?: RequestOutputFormat
  capabilities: ModelCapabilities
  signal: AbortSignal
}

/** One retry backoff, surfaced through `WireRuntime.onRetry`. */
export interface WireRetryInfo {
  attempt: number
  maxRetries: number
  delayMs: number
}

/** Session-resolved transport facts and defaults. Never part of the seam
 *  view: the test seam bypasses the real streamer exactly as before. */
export interface WireRuntime {
  baseUrl: string
  authToken: string
  /** Resolved output cap for this request (prepared.maxTokens wins). */
  maxTokens: number
  /** Live session thinking config; a prepared per-request override wins. */
  thinking?: ThinkingSetting
  thinkingDisplay?: ThinkingDisplay
  effort?: EffortLevel
  fastMode?: boolean
  supportsRestart?: boolean
  retryBudgetMs?: number
  onRetry: (info: WireRetryInfo) => Promise<void>
}

/** The test seam (provider._testStream): receives the prepared wire request,
 *  yields canonical events. Not part of the public contract. */
export type WireStreamSeam = (req: PreparedWireRequest) => AsyncIterable<CanonicalEvent>

/** Prepare context: the route facts and the session's projection options. */
export interface WirePrepareContext {
  capabilities: ModelCapabilities
  projection: NativeProjectionOptions
}

export interface WireProtocol {
  readonly id: WireProtocolId
  /** Neutral request → protocol wire view. Must not mutate the request. The
   *  session passes its NativeStreamRequest (a strict superset); the adapter
   *  consumes appendMessages/maxTokens when present and ignores forkProfile. */
  prepare(req: NativeStreamRequest, ctx: WirePrepareContext): Promise<PreparedWireRequest>
  /** Execute a prepared request with retry; yield canonical events. A clean
   *  end means the message COMPLETED — a failed attempt must retry or throw,
   *  never end silently (the 2026-12-07 empty-stream contract). */
  stream(prepared: PreparedWireRequest, runtime: WireRuntime): AsyncIterable<CanonicalEvent>
}