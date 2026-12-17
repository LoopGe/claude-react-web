import { describe, expect, it } from 'vitest'
import { reconcileConnectorContext } from './connector-context.js'
import { isConnectorContextSource } from './vocabulary/source.js'
import type { RequestMessage } from './vocabulary/message.js'

const ENTRIES = [
  { id: 'cli:acme', text: 'Acme CLI: run `acme-cli` by its absolute path "/opt/acme-cli".' },
  { id: 'mcp:linear', text: 'Tools named `mcp__linear__*` come from the Linear plugin.' },
]

function textOf(message: RequestMessage): string {
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block && typeof block === 'object' && (block as { type?: string }).type === 'text'
    ? String((block as { text?: string }).text ?? '')
    : '')).join('')
}

describe('connector runtime context reconciliation', () => {
  it('emits nothing when there are no entries and no visible predecessor', () => {
    expect(reconcileConnectorContext([], [])).toBeNull()
  })

  it('emits an initial baseline snapshot carrying the entries, then null while unchanged', () => {
    const message = reconcileConnectorContext(ENTRIES, [])
    expect(message).not.toBeNull()
    expect(isConnectorContextSource(message!.source)).toBe(true)
    const source = message!.source
    if (!isConnectorContextSource(source)) throw new Error('expected connector-context')
    expect(source.form).toBe('snapshot')
    expect(source.sections).toEqual([
      { name: 'cli:acme', text: ENTRIES[0].text },
      { name: 'mcp:linear', text: ENTRIES[1].text },
    ])
    const text = textOf(message!)
    expect(text).toContain('Connector runtime context:')
    expect(text).toContain('mcp__linear__*')
    expect(text).toContain('<system-reminder>')

    const history = [message!] as RequestMessage[]
    expect(reconcileConnectorContext(ENTRIES, history)).toBeNull()
  })

  it('emits a replacement when the sections change, and a retirement notice when they all go away', () => {
    const baseline = reconcileConnectorContext(ENTRIES, [])!
    const updated = reconcileConnectorContext([ENTRIES[1]], [baseline] as RequestMessage[])!
    expect(textOf(updated)).toContain('replaces every earlier connector runtime context')
    expect(textOf(updated)).toContain('mcp__linear__*')
    expect(textOf(updated)).not.toContain('acme-cli')

    const retired = reconcileConnectorContext([], [baseline, updated] as RequestMessage[])!
    expect(isConnectorContextSource(retired.source)).toBe(true)
    if (!isConnectorContextSource(retired.source)) throw new Error('expected connector-context')
    expect(retired.source.sections).toEqual([])
    expect(textOf(retired)).toContain('No connector runtime context is active')

    // Retired + still empty on the next round → nothing to publish.
    expect(reconcileConnectorContext([], [baseline, updated, retired] as RequestMessage[])).toBeNull()
  })

  it('ignores malformed sections in history and empty entry text', () => {
    const malformed = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'x' }],
      source: { kind: 'connector-context', form: 'snapshot', sections: [{ name: 'x' }, null] },
    }
    const next = reconcileConnectorContext(
      [{ id: 'mcp:linear', text: 'hello' }],
      [malformed as unknown as RequestMessage] as RequestMessage[],
    )
    expect(next).not.toBeNull()
    expect(textOf(next!)).toContain('hello')
    expect(textOf(next!)).toContain('replaces every earlier connector runtime context')
    expect(reconcileConnectorContext([{ id: 'a', text: '   ' }], [])).toBeNull()
  })
})
