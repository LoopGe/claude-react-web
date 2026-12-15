// The wire-protocol registry: one adapter per ProviderProtocol dialect.
// Sessions and the headless runners resolve their adapter here instead of
// importing a concrete protocol module.

import type { ProviderProtocol } from '../../../../shared/profile.js'
import { ANTHROPIC_PROTOCOL } from './anthropic-protocol.js'
import { OPENAI_CHAT_PROTOCOL } from './openai-chat-protocol.js'
import type { WireProtocol } from './protocol.js'

const PROTOCOLS: Readonly<Record<ProviderProtocol, WireProtocol>> = Object.freeze({
  anthropic: ANTHROPIC_PROTOCOL,
  'openai-chat': OPENAI_CHAT_PROTOCOL,
})

export function wireProtocolFor(protocol: ProviderProtocol): WireProtocol {
  return PROTOCOLS[protocol]
}