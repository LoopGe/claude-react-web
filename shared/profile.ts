// Provider profile shapes: the neutral type definitions behind the host
// config layer and the providers. This module imports nothing at runtime, so
// it is safe to import from both host and host-free code.

import type { ModelCapabilityDeclaration } from './model-capability.js'

/** The wire dialect a profile's endpoint speaks. `anthropic` is the Messages
 *  API (the original dialect); `openai-chat` is the OpenAI Chat Completions
 *  shape served by OpenAI and compatible gateways. Absent on a profile means
 *  `anthropic` (profiles written before the seam stay valid). */
export type ProviderProtocol = 'anthropic' | 'openai-chat'

export const PROVIDER_PROTOCOLS: readonly ProviderProtocol[] = Object.freeze(['anthropic', 'openai-chat'])

export function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return value === 'anthropic' || value === 'openai-chat'
}

/** Resolve a profile's effective protocol (absent = anthropic). */
export function profileProtocol(profile: { protocol?: ProviderProtocol }): ProviderProtocol {
  return profile.protocol ?? 'anthropic'
}

/** Default model ids per wire protocol — the single source for the server
 *  defaults (server/config.ts DEFAULTS.modelList) and the setup wizard's
 *  scaffold list. OpenAI ids are a starting point the user can edit. */
export const DEFAULT_ANTHROPIC_MODELS: readonly string[] = Object.freeze([
  'anthropic/claude-sonnet-4-20250514',
  'claude-opus-4-20250514',
  'claude-haiku-3-5-20241022',
])

export const DEFAULT_OPENAI_MODELS: readonly string[] = Object.freeze(['gpt-4o', 'gpt-4o-mini'])

/** The scaffold model list for a profile speaking `protocol`. `fallback` is
 *  the Anthropic-side list to use when the caller has one (e.g. a template
 *  profile's list); omitted = the shipped Anthropic scaffold. */
export function defaultModelsForProtocol(
  protocol: ProviderProtocol,
  fallback: readonly string[] = DEFAULT_ANTHROPIC_MODELS,
): readonly string[] {
  return protocol === 'openai-chat' ? DEFAULT_OPENAI_MODELS : fallback
}

/** Default API roots per wire protocol — the single source for profile
 *  defaults on the server and the setup copy on the client. For openai-chat
 *  the root includes `/v1` (the adapter appends `/chat/completions`). */
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'

export function defaultBaseUrlForProtocol(protocol: ProviderProtocol): string {
  return protocol === 'openai-chat' ? DEFAULT_OPENAI_BASE_URL : DEFAULT_ANTHROPIC_BASE_URL
}

/** A named subscription bundle. `modelList[0]` is the profile's default
 *  model. authToken is the Anthropic/gateway API key (NOT the web access
 *  token). */
export interface ProviderProfile {
  id: string
  name: string
  authToken: string
  baseUrl: string
  /** Wire dialect for this endpoint; absent = `anthropic`. For openai-chat,
   *  baseUrl is the API root including `/v1` (e.g. https://api.openai.com/v1). */
  protocol?: ProviderProtocol
  modelList: readonly string[]
  /** Exact request model id → context capacity. No cross-profile inheritance. */
  modelContextWindows?: Readonly<Record<string, number>>
  /** Exact request model id → declared capabilities (thinking / effort /
   *  fast mode). No cross-profile inheritance: one gateway's facts must not
   *  apply to another's route. Absent fields fall back to the shipped catalog
   *  and then to the fail-soft route default (`shared/model-capability.ts`). */
  modelCapabilities?: Readonly<Record<string, ModelCapabilityDeclaration>>
  /** Route ceiling and fallback for the per-request output cap. Absent/0 =
   *  follow `config.maxOutputTokens`. A model fact (endpoint listing or the
   *  shipped catalog) is clamped by this value; a per-model override below
   *  wins over both. */
  maxOutputTokens?: number
  /** Exact request model id → output cap. No cross-profile inheritance; the
   *  explicit user intent outranks listing/catalog facts. */
  modelMaxOutputTokens?: Readonly<Record<string, number>>
  /** Model for AI session recaps. EMPTY = use the session's own model.
   *  Never a hardcoded default: a model id this profile's provider does not
   *  serve is rejected at request time (third-party gateways answer 401 for
   *  an unroutable model), so "unset" has to stay expressible. */
  recapModel: string
}
