import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { mergeCompactInstructions, summarizeForCompact } from './compact-summary.js'
import { callAnthropicMessages } from './anthropic-api.js'
import { __setConfigForTest, config } from './config.js'

vi.mock('./anthropic-api.js', () => ({
  callAnthropicMessages: vi.fn(),
}))

function userMsg(text: string): SDKMessage {
  return {
    type: 'user',
    uuid: 'u1',
    message: { role: 'user', content: text },
  } as unknown as SDKMessage
}

function assistantMsg(text: string): SDKMessage {
  return {
    type: 'assistant',
    uuid: 'a1',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  } as unknown as SDKMessage
}

describe('summarizeForCompact', () => {
  const mockCall = vi.mocked(callAnthropicMessages)
  let origConfig: typeof config
  // The session's aux target: endpoint + credential + resolved model, all
  // resolved by SessionManager.auxTargetFor (its own tests cover the
  // resolution rules; here we assert it is what reaches the request).
  const TARGET = {
    model: 'anthropic/claude-sonnet-4-20250514',
    baseUrl: 'https://gw-session',
    authToken: 'sk-session',
  }

  beforeEach(() => {
    origConfig = { ...config }
    mockCall.mockReset()
    mockCall.mockResolvedValue('  The user is building a settings panel.  ')
  })

  afterEach(() => {
    __setConfigForTest(origConfig)
  })

  it('builds a transcript from the history and returns the trimmed summary', async () => {
    const summary = await summarizeForCompact([
      userMsg('Add a dark mode toggle'),
      assistantMsg('I will add a theme variable and wire the toggle in SettingsPanel.'),
    ], TARGET)
    expect(summary).toBe('The user is building a settings panel.')
    expect(mockCall).toHaveBeenCalledTimes(1)
    const opts = mockCall.mock.calls[0][0]
    expect(opts.model).toBe(TARGET.model)
    expect(opts.maxTokens).toBe(2048)
    expect(opts.temperature).toBe(0)
    // The transcript must carry the actual conversation (not a generic recap).
    expect(opts.userContent).toContain('dark mode toggle')
    expect(opts.system).toContain('compressing a Claude Code conversation')
  })

  it('passes the session target (its own endpoint + token) through', async () => {
    // Compact summarisation is a session-scoped call: it must authenticate
    // against the session's profile, not the globally active one.
    __setConfigForTest({ ...origConfig, authToken: 'sk-global', baseUrl: 'https://gw-global' })
    await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(mockCall.mock.calls[0][0].target).toMatchObject({
      baseUrl: 'https://gw-session',
      authToken: 'sk-session',
    })
  })

  it('forwards the caller-owned deadline signal to the API call', async () => {
    // User-invoked compact passes a long deadline; the summariser must hand
    // it to callAnthropicMessages verbatim so it overrides the 30s default.
    const controller = new AbortController()
    await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET, {
      signal: controller.signal,
    })
    expect(mockCall.mock.calls[0][0].signal).toBe(controller.signal)
  })

  it('leaves the deadline to the aux default when the caller passes no signal', async () => {
    // The send-blocking native auto-compact relies on the short fail-open
    // cap: no caller signal must reach the API call as undefined, not a
    // fabricated long deadline. (The 30s default itself is pinned in
    // anthropic-api.test.ts, where it lives.)
    await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(mockCall.mock.calls[0][0].signal).toBeUndefined()
  })

  it('returns an empty string (without calling the API) for empty history', async () => {
    const summary = await summarizeForCompact([])
    expect(summary).toBe('')
    expect(mockCall).not.toHaveBeenCalled()
  })

  it('returns an empty string for history with no user/assistant text', async () => {
    const resultOnly = { type: 'result', uuid: 'r1' } as unknown as SDKMessage
    const summary = await summarizeForCompact([resultOnly])
    expect(summary).toBe('')
    expect(mockCall).not.toHaveBeenCalled()
  })

  it('throws when the session target has no authToken', async () => {
    // The global config's token is irrelevant: compact authenticates as the
    // session, so a missing token on ITS profile is the failure.
    __setConfigForTest({ ...origConfig, authToken: 'sk-global' })
    await expect(
      summarizeForCompact([userMsg('hi'), assistantMsg('hello')], { ...TARGET, authToken: '' }),
    ).rejects.toThrow(/authToken/)
  })

  it('throws when the session target has no model', async () => {
    await expect(
      summarizeForCompact([userMsg('hi'), assistantMsg('hello')], { ...TARGET, model: '' }),
    ).rejects.toThrow(/No model configured/)
  })

  it('throws when there is no session target at all', async () => {
    __setConfigForTest({ ...origConfig, authToken: 'test-token-123' })
    await expect(summarizeForCompact([userMsg('hi'), assistantMsg('hello')])).rejects.toThrow(
      /authToken/,
    )
  })

  it('collapses whitespace runs in the returned summary', async () => {
    mockCall.mockResolvedValueOnce('line one\n\n\n   line two    end')
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe('line one line two end')
  })

  it('summarizes attachment-only input instead of treating it as empty history', async () => {
    const summary = await summarizeForCompact([], TARGET, {
      attachmentContent: [{ type: 'text', text: 'Upload id: notes\nhello from the attachment' }],
      effectiveModel: 'effective-session-model',
    })

    expect(summary).toBe('The user is building a settings panel.')
    const opts = mockCall.mock.calls[0][0]
    expect(opts.model).toBe(TARGET.model)
    expect(opts.userContent).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', text: expect.stringContaining('hello from the attachment') }),
    ]))
  })

  it('uses the effective session model only when compact content carries native media', async () => {
    await summarizeForCompact([], TARGET, {
      attachmentContent: [{
        type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
      }],
      effectiveModel: 'effective-session-model',
    })

    expect(mockCall.mock.calls[0][0].model).toBe('effective-session-model')
  })

  it('rejects a blank summary whenever attachment input was present', async () => {
    mockCall.mockResolvedValueOnce('  \n\t ')
    await expect(summarizeForCompact([], TARGET, {
      attachmentContent: [{ type: 'text', text: 'Upload id: notes' }],
      effectiveModel: 'effective-session-model',
    })).rejects.toThrow(/empty/i)
  })
})

// CLI parity (research §13.3, Ryt): the user's `/compact` focus instructions
// come first, PreCompact exit-0 stdout appends after them — single newline.
describe('mergeCompactInstructions', () => {
  it('appends hook stdout after the user focus instructions with a single newline', () => {
    expect(mergeCompactInstructions('keep API decisions', 'hook extra')).toBe('keep API decisions\nhook extra')
  })

  it('returns the user instructions when no hook contributed', () => {
    expect(mergeCompactInstructions('keep API decisions', undefined)).toBe('keep API decisions')
  })

  it('returns the hook instructions when the user gave none', () => {
    expect(mergeCompactInstructions(undefined, 'hook extra')).toBe('hook extra')
  })

  it('is undefined when neither side contributed', () => {
    expect(mergeCompactInstructions(undefined, undefined)).toBeUndefined()
  })

  it('treats an empty side as absent (Ryt falsy branches)', () => {
    expect(mergeCompactInstructions('', 'hook extra')).toBe('hook extra')
    expect(mergeCompactInstructions('keep', '')).toBe('keep')
    expect(mergeCompactInstructions('', '')).toBeUndefined()
  })
})
