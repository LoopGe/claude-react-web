import { describe, expect, it } from 'vitest'
import {
  defineRpc,
  defineTool,
  ok,
  RpcHandlerError,
  rpcEmptyInput,
  rpcOptionalNumber,
  rpcParams,
  rpcPassthroughOutput,
  rpcRequiredString,
  z,
} from '../../plugin-api/src/index.js'
import {
  createTestClientHostApi,
  createTestPanelUiKit,
  createTestPluginContext,
  createTestRpcClientStub,
  createTestRpcHost,
  createTestToolContext,
  invokeTool,
  TestRpcCallError,
} from '../src/index.js'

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

  it('records RPC registrations and offers a stubbable host.rpc', async () => {
    const contract = {
      id: 'demo',
      methods: {
        ping: {
          input: {
            '~standard': {
              version: 1 as const,
              vendor: 'test',
              validate: (value: unknown) => ({ value: String(value) }),
            },
          },
          output: {
            '~standard': {
              version: 1 as const,
              vendor: 'test',
              validate: (value: unknown) => ({ value: String(value) }),
            },
          },
        },
      },
    }
    const ctx = createTestPluginContext()
    const registration = ctx.rpc.register(contract, { ping: async (input) => String(input).toUpperCase() })
    expect(ctx.registeredRpcs).toHaveLength(1)
    expect(ctx.registeredRpcs[0]!.contract).toBe(contract)
    registration.dispose()
    expect(ctx.registeredRpcs).toHaveLength(0)

    const host = createTestClientHostApi()
    await expect((host.rpc(contract) as any).ping('x')).rejects.toThrow(/not stubbed/)
    const custom = createTestClientHostApi({
      rpc: () =>
        ({
          ping: async (input: string) => input.toUpperCase(),
          events: { on: () => () => {} },
        }) as never,
    })
    expect(await (custom.rpc(contract) as any).ping('hi')).toBe('HI')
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

  it('builds DOM-free panel nodes with the typed test panel UI kit', () => {
    const ui = createTestPanelUiKit()
    const onClick = () => {}
    const row = ui.row({
      key: 'own:fact.md',
      focusId: 'row-fact',
      icon: 'book',
      tone: 'accent',
      title: 'fact.md',
      titleVariant: 'mono',
      description: 'Indentation preference',
      meta: ['own', '2m'],
      chevron: true,
      onClick,
    })
    expect(row).toMatchObject({
      type: 'row',
      props: { key: 'own:fact.md', focusId: 'row-fact', icon: 'book', tone: 'accent', title: 'fact.md' },
    })
    const page = ui.page({
      viewKey: 'list',
      label: 'Memory',
      children: [
        ui.card({
          label: 'Index',
          children: [ui.cardHead({ title: 'MEMORY.md', titleVariant: 'mono' }), ui.markdown({ text: '# Hi' })],
        }),
        false,
        row,
      ],
    })
    expect(page.type).toBe('page')
    expect(page.props).toEqual({ viewKey: 'list', label: 'Memory' })
    expect(Array.isArray(page.children)).toBe(true)
    expect(ui.dot('ok')).toEqual({ type: 'dot', props: { tone: 'ok' } })
    expect(ui.divider()).toEqual({ type: 'divider', props: {} })
    expect(ui.skeleton().type).toBe('skeleton')
    expect(ui.searchField({ value: 'q', placeholder: 'Search', ariaLabel: 'Search memory', onInput: () => {} }).props.value).toBe('q')
    expect(ui.settingsGroup({ title: 'Memory', children: [] })).toEqual({
      type: 'settingsGroup',
      props: { title: 'Memory' },
      children: [],
    })
    expect(ui.settingsRow({ title: 'Auto-memory', children: ui.switch({ checked: true, label: 'Auto-memory', onChange: () => {} }) }).type).toBe('settingsRow')
    expect(ui.textField({ value: '/mem', label: 'Directory', onCommit: () => {} }).props.value).toBe('/mem')
    expect(ui.linkButton({ label: 'Reset', onClick: () => {} }).props.label).toBe('Reset')
  })

  it('records panel view registration through the test client host API', async () => {
    const host = createTestClientHostApi({ pluginId: 'com.example.memory' })
    expect(host.ui.page({ children: [] }).type).toBe('page')
    const order: string[] = []
    host.effect(() => () => {
      order.push('cleanup')
    })
    const dispose = host.registerPanelView('memory', {
      create: (ctx) => ({
        render: () => host.ui.header({ title: `Memory ${ctx.sessionId}` }),
        dispose: () => {
          order.push('view-disposed')
        },
      }),
    })
    expect(host.registeredPanelViews).toHaveLength(1)
    const view = host.registeredPanelViews[0].definition.create({
      pluginId: host.pluginId,
      panelId: 'memory',
      sessionId: 's-1',
      cwd: '/repo',
      services: { locale: 'en' },
      invalidate: () => {},
      close: () => {},
    })
    expect(view.render()).toMatchObject({ type: 'header', props: { title: 'Memory s-1' } })
    dispose()
    expect(host.registeredPanelViews).toHaveLength(0)
    await expect(host.updateSessionSettings('s-1', { autoMemoryEnabled: false })).rejects.toThrow(
      'updateSessionSettings is not stubbed',
    )
    await host.dispose()
    expect(order).toEqual(['cleanup'])
  })

  it('runs contract handlers through createTestRpcHost with validation and events', async () => {
    const contract = defineRpc({
      id: 'counter',
      methods: {
        add: {
          scope: 'session',
          input: rpcParams((o) => ({
            name: rpcRequiredString(o, 'name'),
            amount: rpcOptionalNumber(o, 'amount'),
          })),
          output: rpcPassthroughOutput<{ total: number }>(),
        },
        fail: {
          input: rpcEmptyInput(),
          output: rpcPassthroughOutput<string>(),
          errors: { busy: z.object({ retryAfterMs: z.number() }) },
        },
      },
      events: { ticked: { scope: 'session', data: z.object({ total: z.number() }) } },
    })
    const rpcHost = createTestRpcHost({ pluginId: 'com.example.counter' })
    const registration = rpcHost.ctx.rpc.register(contract, {
      add: (input, call) => {
        expect(call.sessionId).toBe('s-1')
        expect(call.sessionSettings).toEqual({ enabled: true })
        return { total: (input.amount ?? 1) + input.name.length }
      },
      fail: () => {
        throw new RpcHandlerError('busy', 'try later', { retryAfterMs: 5 })
      },
    })

    expect(rpcHost.registeredRpcs).toHaveLength(1)
    expect(
      await rpcHost.invoke('counter', 'add', { name: 'ab', amount: 3 }, {
        sessionId: 's-1',
        sessionSettings: { enabled: true },
      }),
    ).toEqual({ total: 5 })
    await expect(rpcHost.invoke('counter', 'add', { name: 'ab' })).rejects.toThrow(/requires a sessionId/)
    await expect(rpcHost.invoke('counter', 'add', { name: '' }, { sessionId: 's-1' })).rejects.toThrow(/name is required/)
    await expect(rpcHost.invoke('counter', 'nope', undefined, { sessionId: 's-1' })).rejects.toThrow(/unknown rpc/)

    const err = await rpcHost.invoke('counter', 'fail', undefined, { sessionId: 's-1' }).catch((e) => e)
    expect(err).toBeInstanceOf(TestRpcCallError)
    expect(err).toMatchObject({ type: 'busy', message: 'try later', data: { retryAfterMs: 5 }, status: 422 })
    const badData = createTestRpcHost({ pluginId: 'com.example.counter' })
    badData.ctx.rpc.register(contract, {
      add: () => ({ total: 0 }),
      fail: () => new RpcHandlerError('busy', 'try later', { retryAfterMs: 'soon' }),
    })
    await expect(badData.invoke('counter', 'fail', undefined, { sessionId: 's-1' })).rejects.toThrow(
      /expected number/,
    )

    registration.events.emit('ticked', { total: 5 }, { sessionId: 's-1' })
    expect(rpcHost.events).toEqual([{ rpcId: 'counter', event: 'ticked', data: { total: 5 }, sessionId: 's-1' }])
    expect(() => registration.events.emit('ticked', { total: 'x' } as never, { sessionId: 's-1' })).toThrow()
    expect(() =>
      (registration.events.emit as (...args: unknown[]) => void)('ticked', { total: 1 }),
    ).toThrow(/requires a sessionId/)

    registration.dispose()
    expect(rpcHost.registeredRpcs).toHaveLength(0)
    await expect(rpcHost.invoke('counter', 'add', { name: 'ab' }, { sessionId: 's-1' })).rejects.toThrow(
      /unknown rpc/,
    )
    rpcHost.dispose()
  })

  it('records client RPC calls and injects client host stubs', async () => {
    const contract = defineRpc({
      id: 'counter',
      methods: {
        add: {
          scope: 'session',
          input: rpcParams((o) => ({ name: rpcRequiredString(o, 'name') })),
          output: rpcPassthroughOutput<{ total: number }>(),
        },
      },
    })
    const stub = createTestRpcClientStub({
      add: (params, call) => ({ total: String(params.name).length + (call.sessionId ? 1 : 0) }),
    })
    const host = createTestClientHostApi({
      pluginId: 'com.example.counter',
      rpc: stub.rpc,
      executeCommand: async () => ({ type: 'none', invocationId: 'inv-1' }),
      updateSessionSettings: async () => {},
    })
    const client = host.rpc(contract, { sessionId: 's-9' })
    expect(await client.add({ name: 'abc' })).toEqual({ total: 4 })
    expect(stub.calls).toEqual([{ sessionId: 's-9', op: 'add', params: { name: 'abc' } }])
    expect(await host.executeCommand('counter.add')).toEqual({ type: 'none', invocationId: 'inv-1' })
    await expect(host.updateSessionSettings('s-9', { enabled: true })).resolves.toBeUndefined()
    await expect((host.rpc(contract) as any).add({ name: 'x' })).resolves.toEqual({ total: 1 })
  })
})
