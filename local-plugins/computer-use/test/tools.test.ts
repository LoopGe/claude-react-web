import * as z from 'zod'
import { describe, expect, it } from 'vitest'
import type {
  CallToolResult,
  PluginToolContext,
  PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import {
  ComputerUseService,
  type HelperClient,
} from '../src/computer-use-service.js'
import {
  CuaHelperError,
  type CuaHelperCallOptions,
  type CuaHelperClientOptions,
  type CuaHelperHelloResult,
} from '../src/helper-client.js'
import { createComputerUseRpc } from '../src/rpc.js'
import { buildComputerUseTools } from '../src/tools.js'

interface RecordedCall {
  method: string
  params: Record<string, unknown>
  options?: CuaHelperCallOptions
}

class FakeHelper implements HelperClient {
  info: CuaHelperHelloResult | null = null
  running = false
  calls: RecordedCall[] = []
  responses: Record<string, (params: Record<string, unknown>) => unknown> = {}

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: CuaHelperCallOptions,
  ): Promise<T> {
    this.calls.push({ method, params, options })
    const handler = this.responses[method]
    if (!handler) throw new CuaHelperError('UNKNOWN_METHOD', `unexpected method ${method}`)
    return (await handler(params)) as T
  }

  async dispose(): Promise<void> {
    this.running = false
  }

  last(method: string): RecordedCall {
    const matches = this.calls.filter((call) => call.method === method)
    if (matches.length === 0) throw new Error(`no recorded ${method}`)
    return matches[matches.length - 1]
  }
}

function context(sessionId = 'sess-1'): PluginToolContext {
  return {
    sessionId,
    cwd: 'C:\\work',
    signal: new AbortController().signal,
  } as unknown as PluginToolContext
}

function setup(options: {
  helper?: FakeHelper
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  maxImageSide?: number
  maxScreenshotBytes?: number
  createClient?: (config: CuaHelperClientOptions) => HelperClient
}) {
  const helper = options.helper ?? new FakeHelper()
  let capturedOptions: CuaHelperClientOptions | undefined
  const service = new ComputerUseService({
    helperPath: 'C:/plugin/CuaHelper.exe',
    platform: options.platform ?? 'win32',
    exists: options.exists ?? (() => true),
    maxImageSide: options.maxImageSide,
    maxScreenshotBytes: options.maxScreenshotBytes,
    createClient: (config) => {
      capturedOptions = config
      return options.createClient ? options.createClient(config) : helper
    },
  })
  const tools = new Map(
    buildComputerUseTools(z, (definition) => definition, service).map((tool) => [tool.name, tool]),
  )
  async function call(name: string, args: Record<string, unknown>, ctx = context()): Promise<CallToolResult> {
    const tool: PluginToolDefinition | undefined = tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.handler(args, ctx)
  }
  return { helper, service, tools, call, clientOptions: () => capturedOptions }
}

function textOf(result: CallToolResult): string {
  const block = result.content[0]
  if (!block || block.type !== 'text') throw new Error('expected text content')
  return block.text
}

describe('Computer Use tools', () => {
  it('registers the expected tools and read-only annotations', () => {
    const { tools } = setup({})
    expect([...tools.keys()]).toEqual([
      'cua_list_windows',
      'cua_observe',
      'cua_screenshot',
      'cua_click',
      'cua_drag',
      'cua_scroll',
      'cua_type',
      'cua_key',
      'cua_invoke',
      'cua_set_value',
      'cua_activate',
      'cua_launch',
    ])
    expect(tools.get('cua_list_windows')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_observe')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_screenshot')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_click')?.annotations).toBeUndefined()
  })

  it('lists windows, formats flags, and retries read-only helper calls', async () => {
    const { helper, call } = setup({})
    helper.responses.listWindows = () => ({
      windows: [
        {
          windowId: 'w1',
          title: 'Editor',
          processName: 'code.exe',
          pid: 42,
          bounds: { x: 10, y: 20, width: 800, height: 600 },
          foreground: true,
          elevated: false,
          integrity: 'medium',
        },
        {
          windowId: 'w2',
          title: 'Admin',
          processName: 'admin.exe',
          pid: 7,
          elevated: true,
          integrity: 'high',
          minimized: true,
        },
        { windowId: 'w3', title: 'Unknown', elevated: null, integrity: 'unknown' },
      ],
      truncated: true,
    })
    const result = await call('cua_list_windows', {})
    expect(result.isError).toBeFalsy()
    const text = textOf(result)
    expect(text).toContain('w1 "Editor" (code.exe pid 42) at 10,20 800x600 foreground')
    expect(text).toContain('w2 "Admin" (admin.exe pid 7) minimized elevated')
    expect(text).toContain('w3 "Unknown" integrity=unknown')
    expect(text).toContain('(window list truncated)')
    expect(helper.last('listWindows').options).toMatchObject({ retryOnExit: true })
    expect(helper.last('listWindows').options?.signal).toBeInstanceOf(AbortSignal)
  })

  it('requires an active window and an observation before acting', async () => {
    const { call } = setup({})
    const noWindow = await call('cua_click', { x: 1, y: 2 })
    expect(noWindow.isError).toBe(true)
    expect(textOf(noWindow)).toContain('NO_ACTIVE_WINDOW')
  })

  it('observes, clicks by element, screenshots, and clicks by capture coordinates', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      width: 800,
      height: 600,
      nodeCount: 2,
      truncated: false,
      elements: [
        { elementId: 'e1', role: 'Window', name: 'Editor', bounds: { x: 0, y: 0, width: 800, height: 600 } },
        {
          elementId: 'e2',
          parentId: 'e1',
          role: 'Button',
          name: 'Click Me',
          patterns: ['Invoke'],
          bounds: { x: 10, y: 10, width: 50, height: 20 },
        },
        { elementId: 'e3', parentId: 'e1', role: 'Edit', value: 'secret? no', password: true },
      ],
    })
    helper.responses.click = () => ({ clicked: true, button: 'right', count: 2, x: 35, y: 20 })
    helper.responses.screenshot = () => ({
      captureId: 'c1',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'aGVsbG8=',
      pixelWidth: 400,
      pixelHeight: 300,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.5,
      capturedAt: 12345,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
    })

    const observed = await call('cua_observe', { window_id: 'w1', max_nodes: 120, max_depth: 9 })
    expect(observed.isError).toBeFalsy()
    const text = textOf(observed)
    expect(text).toContain('snapshot s1 · window w1 "Editor" · 800x600 · 2 nodes')
    expect(text).toContain('  e2 Button "Click Me" [Invoke] @10,10 50x20')
    expect(text).toContain('  e3 Edit password')
    expect(text).not.toContain('secret? no')
    expect(helper.last('observe').params).toEqual({ windowId: 'w1', maxNodes: 120, maxDepth: 9 })
    expect(helper.last('observe').options).toMatchObject({ retryOnExit: true })

    const clicked = await call('cua_click', {
      element_id: 'e2',
      button: 'right',
      count: 2,
      modifiers: ['ctrl'],
    })
    expect(clicked.isError).toBeFalsy()
    expect(textOf(clicked)).toContain('Clicked right on element e2.')
    expect(helper.last('click').params).toEqual({
      windowId: 'w1',
      target: { snapshotId: 's1', elementId: 'e2' },
      button: 'right',
      count: 2,
      modifiers: ['ctrl'],
    })
    expect(helper.last('click').options?.retryOnExit).toBeUndefined()

    const pointBeforeShot = await call('cua_click', { x: 10, y: 20 })
    expect(pointBeforeShot.isError).toBe(true)
    expect(textOf(pointBeforeShot)).toContain('OBSERVATION_REQUIRED')

    const shot = await call('cua_screenshot', {})
    expect(shot.isError).toBeFalsy()
    expect(shot.content).toHaveLength(2)
    expect(shot.content[1]).toEqual({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' })
    expect(textOf(shot)).toContain('Screenshot 400x300 of window w1')
    expect(textOf(shot)).toContain('scale 0.5')
    expect(helper.last('screenshot').params).toEqual({ windowId: 'w1', preview: true })
    expect(helper.last('screenshot').options).toMatchObject({ retryOnExit: true })
    expect(service.status('sess-1').preview).toEqual({
      mimeType: 'image/jpeg',
      data: 'cHJldmlldw==',
      width: 200,
      height: 150,
      capturedAt: 12345,
    })

    const clickedPoint = await call('cua_click', { x: 10, y: 20 })
    expect(clickedPoint.isError).toBeFalsy()
    expect(textOf(clickedPoint)).toContain('Clicked left on (10,20).')
    expect(helper.last('click').params).toEqual({
      windowId: 'w1',
      target: { captureId: 'c1', x: 10, y: 20 },
    })

    const mixed = await call('cua_click', { element_id: 'e2', x: 1, y: 2 })
    expect(mixed.isError).toBe(true)
    expect(textOf(mixed)).toContain('INVALID_ARGUMENT')

    const halfPoint = await call('cua_drag', { from_x: 1, to_element_id: 'e2' })
    expect(halfPoint.isError).toBe(true)
    expect(textOf(halfPoint)).toContain('INVALID_ARGUMENT')
  })

  it('maps drag, scroll, typing, keys, invoke and set_value onto helper calls', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = () => ({
      snapshotId: 's2',
      windowId: 'w1',
      title: 'Editor',
      width: 800,
      height: 600,
      elements: [{ elementId: 'e1', role: 'Window' }, { elementId: 'e2', role: 'Edit' }],
      nodeCount: 2,
      truncated: false,
    })
    helper.responses.screenshot = () => ({
      captureId: 'c9',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'aW1n',
      pixelWidth: 800,
      pixelHeight: 600,
      windowWidth: 800,
      windowHeight: 600,
      scale: 1,
      capturedAt: 1,
    })
    helper.responses.drag = () => ({ dragged: true })
    helper.responses.scroll = () => ({ scrolled: true, dx: 0, dy: 2 })
    helper.responses.typeText = () => ({ typed: 11 })
    helper.responses.pressKey = () => ({ pressed: 'ctrl+a' })
    helper.responses.invokeElement = () => ({ performed: 'Invoke' })
    helper.responses.setValue = () => ({ valueSet: true })
    helper.responses.activateWindow = () => ({ activated: true })
    helper.responses.launchApp = () => ({ pid: 4321, path: 'C:\\Tools\\app.exe' })

    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})

    const dragged = await call('cua_drag', {
      from_element_id: 'e2',
      to_x: 100,
      to_y: 120,
      button: 'left',
      duration_ms: 250,
    })
    expect(dragged.isError).toBeFalsy()
    expect(helper.last('drag').params).toEqual({
      windowId: 'w1',
      from: { snapshotId: 's2', elementId: 'e2' },
      to: { captureId: 'c9', x: 100, y: 120 },
      button: 'left',
      durationMs: 250,
    })

    const scrolled = await call('cua_scroll', { dy: 2, at_x: 50, at_y: 60 })
    expect(scrolled.isError).toBeFalsy()
    expect(helper.last('scroll').params).toEqual({
      windowId: 'w1',
      dx: undefined,
      dy: 2,
      at: { captureId: 'c9', x: 50, y: 60 },
    })

    const typed = await call('cua_type', { text: 'hello world' })
    expect(typed.isError).toBeFalsy()
    expect(helper.last('typeText').params).toEqual({ windowId: 'w1', text: 'hello world' })

    const key = await call('cua_key', { chord: 'ctrl+a' })
    expect(key.isError).toBeFalsy()
    expect(helper.last('pressKey').params).toEqual({ windowId: 'w1', chord: 'ctrl+a' })

    const invoked = await call('cua_invoke', { element_id: 'e2' })
    expect(invoked.isError).toBeFalsy()
    expect(textOf(invoked)).toContain('Performed Invoke on e2.')
    expect(helper.last('invokeElement').params).toEqual({
      windowId: 'w1',
      snapshotId: 's2',
      elementId: 'e2',
    })

    const set = await call('cua_set_value', { element_id: 'e2', value: 'top-secret-value' })
    expect(set.isError).toBeFalsy()
    expect(helper.last('setValue').params).toEqual({
      windowId: 'w1',
      snapshotId: 's2',
      elementId: 'e2',
      value: 'top-secret-value',
    })

    const status = service.status('sess-1')
    const typeActivity = status.activity.find((entry) => entry.tool === 'cua_type')
    const setActivity = status.activity.find((entry) => entry.tool === 'cua_set_value')
    expect(typeActivity?.argsSummary).toBe('text(11 chars)')
    expect(typeActivity?.argsSummary).not.toContain('hello')
    expect(setActivity?.argsSummary).toBe('element=e2')
    expect(setActivity?.argsSummary).not.toContain('top-secret-value')

    const activated = await call('cua_activate', { window_id: 'w1' })
    expect(activated.isError).toBeFalsy()
    expect(helper.last('activateWindow').params).toEqual({ windowId: 'w1' })

    const launched = await call('cua_launch', { path: 'C:\\Tools\\app.exe', args: ['--flag'], cwd: 'C:\\Tools' })
    expect(launched.isError).toBeFalsy()
    expect(textOf(launched)).toContain('Launched C:\\Tools\\app.exe (pid 4321).')
    expect(helper.last('launchApp').params).toEqual({
      path: 'C:\\Tools\\app.exe',
      args: ['--flag'],
      cwd: 'C:\\Tools',
    })
  })

  it('resets observation state when switching windows', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = (params) => ({
      snapshotId: params.windowId === 'w2' ? 's2' : 's1',
      windowId: params.windowId,
      title: params.windowId === 'w2' ? 'Second' : 'First',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = () => ({
      captureId: 'c1',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'aW1n',
      pixelWidth: 10,
      pixelHeight: 10,
      windowWidth: 10,
      windowHeight: 10,
      scale: 1,
      capturedAt: 1,
    })
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    expect(service.status('sess-1')).toMatchObject({
      windowId: 'w1',
      windowTitle: 'First',
      snapshotId: 's1',
      captureId: 'c1',
    })
    await call('cua_observe', { window_id: 'w2' })
    const switched = service.status('sess-1')
    expect(switched.windowId).toBe('w2')
    expect(switched.windowTitle).toBe('Second')
    expect(switched.snapshotId).toBe('s2')
    expect(switched.captureId).toBeNull()
    expect(switched.preview).toBeNull()
  })

  it('maps helper failures to error results and records failed activity', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Admin',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.click = () => {
      throw new CuaHelperError('PERMISSION_DENIED', 'The target window runs at a higher integrity level')
    }
    await call('cua_observe', { window_id: 'w1' })
    const result = await call('cua_click', { element_id: 'e1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('PERMISSION_DENIED: The target window runs at a higher integrity level')
    const activity = service.status('sess-1').activity
    expect(activity[activity.length - 1]).toMatchObject({
      tool: 'cua_click',
      ok: false,
      argsSummary: 'target=element=e1 button=left count=1',
    })
  })

  it('reports unsupported hosts without spawning a client', async () => {
    const linux = setup({ platform: 'linux', createClient: () => new FakeHelper() })
    expect(linux.clientOptions()).toBeUndefined()
    const result = await linux.call('cua_list_windows', {})
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('UNSUPPORTED')
    expect(linux.service.status('s').supported).toBe(false)

    const missing = setup({ exists: () => false })
    const missingResult = await missing.call('cua_list_windows', {})
    expect(missingResult.isError).toBe(true)
    expect(textOf(missingResult)).toContain('helper executable is missing')
  })

  it('clamps configured screenshot limits before constructing the helper client', () => {
    const { clientOptions } = setup({ maxImageSide: 1, maxScreenshotBytes: 1 })
    expect(clientOptions()).toMatchObject({ maxImageSide: 64, maxScreenshotBytes: 64 * 1024 })
    const large = setup({ maxImageSide: 99999, maxScreenshotBytes: 99999999 })
    expect(large.clientOptions()).toMatchObject({
      maxImageSide: 8000,
      maxScreenshotBytes: 5 * 1024 * 1024,
    })
  })

  it('reports helper state and activity through the status RPC', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.1.0',
      pid: 99,
      arch: 'x64',
      osBuild: 26300,
      capabilities: { interactiveDesktop: true, uia: true, capture: 'wgc', input: 'sendInput' },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    const { service } = setup({ helper })
    const rpc = createComputerUseRpc(service)
    const signal = new AbortController().signal
    const result = await rpc(
      {
        invocationId: 'inv-1',
        commandId: 'dev.example.computer-use.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        session: { provider: 'native', cwd: 'C:\\work' },
        op: 'status',
      } as never,
      { signal },
    )
    expect(result.type).toBe('notification')
    if (result.type !== 'notification') throw new Error('expected notification')
    if (result.content?.kind !== 'text') throw new Error('expected text content')
    const status = JSON.parse(result.content.text)
    expect(status).toMatchObject({
      supported: true,
      running: true,
      helper: {
        version: '0.1.0',
        capture: 'wgc',
        input: 'sendInput',
        interactiveDesktop: true,
        maxImageSide: 2000,
      },
    })
    await expect(
      rpc({ invocationId: 'inv-2', commandId: 'x', invokedAt: 1, source: 'global' } as never, { signal }),
    ).rejects.toThrow()
    await expect(
      rpc(
        {
          invocationId: 'inv-3',
          commandId: 'dev.example.computer-use.rpc',
          invokedAt: 1,
          source: 'session',
          sessionId: 'sess-1',
          session: { provider: 'native', cwd: 'C:\\work' },
          op: 'other',
        } as never,
        { signal },
      ),
    ).rejects.toThrow(/unknown rpc op/)
  })

  it('refreshes desktop availability after tool results', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.1.0',
      pid: 100,
      arch: 'x64',
      osBuild: 26300,
      capabilities: { interactiveDesktop: false, uia: true, capture: 'wgc', input: 'sendInput' },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    helper.responses.observe = () => {
      throw new CuaHelperError('NO_INTERACTIVE_DESKTOP', 'The helper is not attached to the active interactive desktop')
    }
    const { service, call } = setup({ helper })
    expect(service.status('sess-1').helper?.interactiveDesktop).toBe(false)
    const failed = await call('cua_observe', { window_id: 'w1' })
    expect(failed.isError).toBe(true)
    expect(service.status('sess-1').helper?.interactiveDesktop).toBe(false)
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    const observed = await call('cua_observe', { window_id: 'w1' })
    expect(observed.isError).toBeFalsy()
    expect(service.status('sess-1').helper?.interactiveDesktop).toBe(true)
  })
})