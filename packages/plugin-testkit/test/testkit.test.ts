import { describe, expect, it } from 'vitest'
import { defineTool, ok, z } from '../../plugin-api/src/index.js'
import { createTestPluginContext, createTestToolContext, invokeTool } from '../src/index.js'

function ping() {
  return defineTool({
    name: 'ping',
    description: 'Ping',
    input: { message: z.string().optional() },
    handler: async ({ message }, ctx) => ok({ sessionId: ctx.sessionId, message: message ?? 'ping' }),
  })
}

describe('plugin-testkit', () => {
  it('invokes a tool with a session-bound fake context', async () => {
    const result = await invokeTool(ping(), { message: 'hi' }, createTestToolContext({ sessionId: 's-1' }))
    const first = result.content[0]
    expect(first?.type).toBe('text')
    const text = first?.type === 'text' ? first.text : ''
    expect(text).toContain('"sessionId": "s-1"')
    expect(text).toContain('"message": "hi"')
  })

  it('never gives the handler a cwd-scoped git escape hatch', () => {
    const ctx = createTestToolContext({ sessionId: 's-2' })
    expect((ctx.git as { sessionId: string }).sessionId).toBe('s-2')
  })

  it('records tool servers registered from activate(ctx)', () => {
    const ctx = createTestPluginContext()
    ctx.tools.register('acme-tools', { tools: [ping()] })
    expect(ctx.registeredToolServers).toEqual([
      { id: 'acme-tools', tools: [expect.objectContaining({ name: 'ping' })] },
    ])
  })

  it('shares one teardown when an abort listener re-enters dispose()', async () => {
    const order: string[] = []
    const ctx = createTestPluginContext()
    ctx.effect(() => () => {
      order.push('first')
    })
    ctx.effect(() => () => {
      order.push('second')
    })
    ctx.effect(() => () => {
      order.push('third')
    })
    let reentrant: Promise<void> | undefined
    ctx.signal.addEventListener('abort', () => {
      reentrant = ctx.dispose()
    })
    await ctx.dispose()
    await reentrant
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('runs recorded effect cleanups LIFO on dispose and aborts the signal', async () => {
    const order: string[] = []
    const ctx = createTestPluginContext()
    ctx.signal.addEventListener('abort', () => order.push('abort'))
    ctx.effect(() => () => {
      order.push('first')
    })
    ctx.effect(() => () => {
      order.push('second')
    })
    await ctx.dispose()
    expect(order).toEqual(['abort', 'second', 'first'])
  })
})
