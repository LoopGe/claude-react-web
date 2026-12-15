import { describe, expect, it } from 'vitest'
import { wireProtocolFor } from './protocols.js'

describe('wire protocol registry', () => {
  it('resolves one adapter per ProviderProtocol', () => {
    expect(wireProtocolFor('anthropic').id).toBe('anthropic')
    expect(wireProtocolFor('openai-chat').id).toBe('openai-chat')
  })
})