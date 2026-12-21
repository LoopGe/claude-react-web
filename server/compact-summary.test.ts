import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { mergeCompactInstructions, summarizeForCompact } from './compact-summary.js'
import { callAnthropicMessagesDetailed } from './anthropic-api.js'
import { __setConfigForTest, config } from './config.js'

vi.mock('./anthropic-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./anthropic-api.js')>()),
  callAnthropicMessages: vi.fn(),
  callAnthropicMessagesDetailed: vi.fn(),
}))

const SUMMARY = '## Objective\n- Build a settings panel.\n\n## Next Move\n1. Finish the toggle.'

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
  const mockCall = vi.mocked(callAnthropicMessagesDetailed)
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
    mockCall.mockResolvedValue({ text: SUMMARY, stopReason: 'end_turn' })
  })

  afterEach(() => {
    __setConfigForTest(origConfig)
  })

  it('builds a transcript from the history and returns the trimmed summary', async () => {
    const summary = await summarizeForCompact([
      userMsg('Add a dark mode toggle'),
      assistantMsg('I will add a theme variable and wire the toggle in SettingsPanel.'),
    ], TARGET)
    expect(summary).toBe(SUMMARY)
    expect(mockCall).toHaveBeenCalledTimes(1)
    const opts = mockCall.mock.calls[0][0]
    expect(opts.model).toBe(TARGET.model)
    expect(opts.maxTokens).toBe(8192)
    expect(opts.temperature).toBe(0)
    // The transcript must carry the actual conversation (not a generic recap).
    expect(opts.userContent).toContain('dark mode toggle')
    expect(opts.system).toContain('structured summary')
    expect(opts.system).toContain('## Objective')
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

  it('preserves Markdown newlines while trimming trailing whitespace and blank runs', async () => {
    mockCall.mockResolvedValueOnce({
      text: '## Objective  \n- line one   \n\n\n\n- line two  ',
      stopReason: 'end_turn',
    })
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe('## Objective\n- line one\n\n- line two')
  })

  it('summarizes attachment-only input instead of treating it as empty history', async () => {
    const summary = await summarizeForCompact([], TARGET, {
      attachmentContent: [{ type: 'text', text: 'Upload id: notes\nhello from the attachment' }],
      effectiveModel: 'effective-session-model',
    })

    expect(summary).toBe(SUMMARY)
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
    mockCall.mockResolvedValue({ text: '  \n\t ', stopReason: 'end_turn' })
    await expect(summarizeForCompact([], TARGET, {
      attachmentContent: [{ type: 'text', text: 'Upload id: notes' }],
      effectiveModel: 'effective-session-model',
    })).rejects.toThrow(/empty/i)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it('sends one nudge when the reply ignores the template and accepts the retry', async () => {
    mockCall
      .mockResolvedValueOnce({ text: 'The user is building a settings panel.', stopReason: 'end_turn' })
      .mockResolvedValueOnce({ text: SUMMARY, stopReason: 'end_turn' })
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe(SUMMARY)
    expect(mockCall).toHaveBeenCalledTimes(2)
    const retry = mockCall.mock.calls[1][0]
    expect(retry.messages).toEqual([
      expect.objectContaining({ role: 'user' }),
      expect.objectContaining({ role: 'assistant', content: 'The user is building a settings panel.' }),
      expect.objectContaining({ role: 'user', content: expect.stringContaining('exact section headings') }),
    ])
  })

  it('fails when the nudge reply still ignores the template', async () => {
    mockCall.mockResolvedValue({ text: 'plain prose with no headings', stopReason: 'end_turn' })
    await expect(summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET))
      .rejects.toThrow(/did not match the required template/)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it('uses the update prompt when a previous checkpoint summary is present', async () => {
    const previous = {
      type: 'user',
      uuid: 'prev',
      isCompactSummary: true,
      message: { role: 'user', content: '## Objective\n- Previous objective' },
    } as unknown as SDKMessage
    await summarizeForCompact([previous, userMsg('Continue the migration')], TARGET)
    const opts = mockCall.mock.calls[0][0]
    expect(opts.system).toContain('Update the existing checkpoint')
    expect(opts.userContent).toContain('Previous objective')
    expect(opts.userContent).toContain('Continue the migration')
  })

  it('retries a truncated summary once with a doubled budget', async () => {
    mockCall
      .mockResolvedValueOnce({ text: 'partial summary', stopReason: 'max_tokens' })
      .mockResolvedValueOnce({ text: SUMMARY, stopReason: 'end_turn' })
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe(SUMMARY)
    expect(mockCall).toHaveBeenCalledTimes(2)
    expect(mockCall.mock.calls[0][0].maxTokens).toBe(8192)
    expect(mockCall.mock.calls[1][0].maxTokens).toBe(16_384)
  })

  it('retries an empty answer stopped by the cap', async () => {
    // Thinking consumed the whole budget: no text, but the truncation fact
    // still drives the retry instead of failing before it.
    mockCall
      .mockResolvedValueOnce({ text: '', stopReason: 'max_tokens' })
      .mockResolvedValueOnce({ text: SUMMARY, stopReason: 'end_turn' })
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe(SUMMARY)
    expect(mockCall).toHaveBeenCalledTimes(2)
    expect(mockCall.mock.calls[0][0].maxTokens).toBe(8192)
    expect(mockCall.mock.calls[1][0].maxTokens).toBe(16_384)
  })

  it('treats the OpenAI length stop as truncation too', async () => {
    mockCall
      .mockResolvedValueOnce({ text: 'partial summary', stopReason: 'length' })
      .mockResolvedValueOnce({ text: SUMMARY, stopReason: 'stop' })
    const summary = await summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET)
    expect(summary).toBe(SUMMARY)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it('throws instead of returning a summary still truncated after the retry', async () => {
    mockCall
      .mockResolvedValueOnce({ text: 'partial summary', stopReason: 'max_tokens' })
      .mockResolvedValueOnce({ text: 'still partial', stopReason: 'max_tokens' })
    await expect(summarizeForCompact([userMsg('hi'), assistantMsg('hello')], TARGET))
      .rejects.toThrow(/truncated/i)
    expect(mockCall).toHaveBeenCalledTimes(2)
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
