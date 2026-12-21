// P1 seam unit pins: the Anthropic adapter's prepare() must reproduce the
// exact wire request the loop used to build inline (messages projection +
// input_schema tool mapping + the optional per-request fields), and the
// runtime assembly must keep the session-default merge rules.

import { describe, expect, it } from 'vitest'
import type { ModelCapabilities } from '../../../../shared/model-capability.js'
import { createAssistantMessage } from '../vocabulary/message.js'
import type { ToolDef } from '../tools/types.js'
import { assembleAnthropicRequest, prepareAnthropicRequest, ANTHROPIC_PROTOCOL } from './anthropic-protocol.js'
import type { NativeStreamRequest, WireRuntime } from './protocol.js'

const CAPS: ModelCapabilities = Object.freeze({
  thinking: true,
  reasoning: { efforts: [{ id: 'low' as const, name: 'Low', wire: 'low' }, { id: 'high' as const, name: 'High', wire: 'high' }], defaultEffort: 'high' as const },
  fastMode: true, source: 'declared',
})

function tool(name: string, schema: Record<string, unknown>): ToolDef {
  return {
    name,
    description: `${name} description`,
    guidance: `${name} guidance`,
    promptOrder: 0,
    schema,
    run: async () => ({ text: '' }),
  }
}

const SIGNAL = new AbortController().signal

function request(over: Partial<NativeStreamRequest> = {}): NativeStreamRequest {
  return {
    model: 'claude-sonnet-4-5',
    system: 'SYS',
    tools: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    signal: SIGNAL,
    ...over,
  }
}

const CTX = { capabilities: CAPS, projection: {} }

describe('prepareAnthropicRequest', () => {
  it('projects neutral messages and maps ToolDefs to input_schema tools', async () => {
    const schema = { type: 'object', properties: { q: { type: 'string' } } }
    const prepared = await prepareAnthropicRequest(
      request({ tools: [tool('Search', schema)] }),
      CTX,
    )
    expect(prepared).toEqual({
      model: 'claude-sonnet-4-5',
      system: 'SYS',
      tools: [{ name: 'Search', description: 'Search description', input_schema: schema }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      capabilities: CAPS,
      signal: SIGNAL,
    })
    // No undefined-valued keys: the pinned seam request compares by field set.
    expect('appendMessages' in prepared).toBe(false)
    expect('maxTokens' in prepared).toBe(false)
    expect('thinking' in prepared).toBe(false)
    expect('outputFormat' in prepared).toBe(false)
  })

  it('projects an empty history to an empty message array', async () => {
    const prepared = await prepareAnthropicRequest(request({ messages: [] }), CTX)
    expect(prepared.messages).toEqual([])
    expect(prepared.tools).toEqual([])
  })

  it('projects the fork tail separately from the prefix', async () => {
    const prepared = await prepareAnthropicRequest(
      request({
        appendMessages: [
          createAssistantMessage({ content: [{ type: 'text', text: 'answer' }], source: { provider: 'anthropic', model: 'm' } }),
          { role: 'user', content: [{ type: 'text', text: 'summarize' }] },
        ],
      }),
      CTX,
    )
    expect(prepared.appendMessages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'summarize' }] },
    ])
    expect(prepared.appendMessages).not.toBe(prepared.messages)
  })

  it('carries the per-request overrides when set', async () => {
    const outputFormat = { type: 'json_schema' as const, schema: { type: 'object' } }
    const prepared = await prepareAnthropicRequest(
      request({ maxTokens: 64, thinking: { type: 'disabled' }, outputFormat }),
      CTX,
    )
    expect(prepared.maxTokens).toBe(64)
    expect(prepared.thinking).toEqual({ type: 'disabled' })
    expect(prepared.outputFormat).toBe(outputFormat)
  })
})

describe('assembleAnthropicRequest', () => {
  const RUNTIME: WireRuntime = {
    baseUrl: 'https://api.example.test',
    authToken: 'tok',
    maxTokens: 100,
    thinking: { type: 'adaptive' },
    thinkingDisplay: 'summarized',
    effort: 'high',
    fastMode: true,
    supportsRestart: true,
    retryBudgetMs: 5_000,
    onRetry: async () => {},
  }

  it('lets the prepared per-request overrides win over session defaults', async () => {
    const prepared = await prepareAnthropicRequest(
      request({ maxTokens: 64, thinking: { type: 'disabled' } }),
      CTX,
    )
    const wire = assembleAnthropicRequest(prepared, RUNTIME)
    expect(wire.maxTokens).toBe(64)
    expect(wire.thinking).toEqual({ type: 'disabled' })
    expect(wire.thinkingDisplay).toBe('summarized')
    expect(wire.effort).toBe('high')
    expect(wire.fastMode).toBe(true)
    expect(wire.supportsRestart).toBe(true)
    expect(wire.retryBudgetMs).toBe(5_000)
    expect(wire.baseUrl).toBe('https://api.example.test')
    expect(wire.authToken).toBe('tok')
  })

  it('falls back to the runtime cap and omits opt-in fields when unset', async () => {
    const prepared = await prepareAnthropicRequest(request(), CTX)
    const wire = assembleAnthropicRequest({ ...prepared }, {
      ...RUNTIME,
      thinking: undefined,
      effort: undefined,
      fastMode: undefined,
      supportsRestart: undefined,
      retryBudgetMs: undefined,
    })
    expect(wire.maxTokens).toBe(100)
    expect(wire.thinking).toBeUndefined()
    expect('supportsRestart' in wire).toBe(false)
    expect('retryBudgetMs' in wire).toBe(false)
    expect('appendMessages' in wire).toBe(false)
    expect('outputFormat' in wire).toBe(false)
  })
})

it('the registered adapter is the anthropic dialect', () => {
  expect(ANTHROPIC_PROTOCOL.id).toBe('anthropic')
})