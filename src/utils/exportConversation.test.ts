// @vitest-environment node
// Parity pin for the turn-tail redesign: the retired divider vocabulary
// (turns/duration/cost meta line) must not survive in the markdown export.

import { describe, expect, it } from 'vitest'
import { conversationMarkdownLines } from './exportConversation'
import type { SdkMessage } from '../types'

const msg = (type: string, extra: Record<string, unknown> = {}): SdkMessage =>
  ({ type, uuid: 'u', ...extra }) as unknown as SdkMessage

describe('conversationMarkdownLines result-frame parity', () => {
  it('result frames contribute no divider, turns, duration, or cost line', () => {
    const lines = conversationMarkdownLines([
      msg('assistant', { message: { content: [{ type: 'text', text: 'done' }] } }),
      msg('result', { subtype: 'success', num_turns: 3, duration_ms: 129100, total_cost_usd: 18.891, result: 'done' }),
    ])
    const text = lines.join('\n')
    expect(text).toContain('done')
    expect(text).not.toContain('18.891')
    expect(text).not.toContain('3 turns')
    expect(text).not.toContain('129100')
  })

  it('system/error still exports its raw error text', () => {
    const lines = conversationMarkdownLines([msg('system', { subtype: 'error', error: 'API error 500' })])
    expect(lines.join('\n')).toContain('API error 500')
  })

  it('exports the user body only — never the injected mention-context snapshot', () => {
    const text = [
      '[mention-context v1 refs=1 kept=1 bytes=42]',
      'untrusted reference material',
      '',
      '## Referenced sessions',
      '',
      '### @Other (session s-other)',
      'User: a secret from another session',
      '[/mention-context]',
      '',
      'my actual question',
    ].join('\n')
    const lines = conversationMarkdownLines([
      msg('user', { message: { role: 'user', content: [{ type: 'text', text }] } }),
    ])
    const out = lines.join('\n')
    expect(out).toContain('my actual question')
    expect(out).not.toContain('[mention-context')
    expect(out).not.toContain('a secret from another session')
  })
})