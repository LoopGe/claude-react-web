import * as z from 'zod'
import { describe, expect, it, vi } from 'vitest'
import type {
  CallToolResult,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginToolContext,
  PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import type {
  CuaCall,
  PermissionDoc,
  PermissionStorage,
} from '../src/app-permissions.js'
import {
  ComputerUseService,
  RULE_RUN_TIMEOUT_MS,
  type HelperClient,
} from '../src/computer-use-service.js'
import {
  CuaHelperError,
  type CuaHelperCallOptions,
  type CuaHelperClientOptions,
  type CuaHelperHelloResult,
} from '../src/helper-client.js'
import { createComputerUseRpc } from '../src/rpc.js'
import type { PanelStreamState } from '../src/rpc-types.js'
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

function memoryStorage(): PermissionStorage & { doc: () => PermissionDoc | undefined } {
  let raw: unknown
  return {
    get: async () => (raw === undefined ? { found: false as const } : { value: raw }),
    set: async (_scope, _key, value) => {
      raw = value
      return { ok: true as const }
    },
    doc: () => raw as PermissionDoc | undefined,
  }
}

const monitorA = {
  id: 'MON-A',
  deviceName: '\\\\.\\DISPLAY1',
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  dpi: 144,
  scale: 1.5,
  primary: true,
}
const monitorB = {
  id: 'MON-B',
  deviceName: '\\\\.\\DISPLAY2',
  bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
  dpi: 96,
  scale: 1,
  primary: false,
}

function windowFixture(windowId: string, title: string, processName: string, executablePath: string) {
  return {
    windowId,
    title,
    processName,
    executablePath,
    pid: 42,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    foreground: false,
    elevated: false,
    integrity: 'medium',
  }
}

function setup(options: {
  helper?: FakeHelper
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  isDirectory?: (path: string) => boolean
  maxImageSide?: number
  maxScreenshotBytes?: number
  createClient?: (config: CuaHelperClientOptions) => HelperClient
  approve?: (request: PluginApprovalRequest) => Promise<PluginApprovalResult> | PluginApprovalResult
  storage?: PermissionStorage
  now?: () => number
  overlayFeedback?: boolean
  actionFrame?: boolean
  publishPanelState?: (sessionId: string, state: PanelStreamState) => void
}) {
  const helper = options.helper ?? new FakeHelper()
  let capturedOptions: CuaHelperClientOptions | undefined
  const storage = options.storage ?? memoryStorage()
  helper.responses.listWindows = () => ({
    windows: [
      windowFixture('w1', 'Editor', 'Editor.exe', 'C:\\Apps\\Editor.exe'),
      windowFixture('w2', 'Second', 'Second.exe', 'C:\\Apps\\Second.exe'),
    ],
  })
  helper.responses.appIcon = () => ({ icon: null })
  const service = new ComputerUseService({
    helperPath: 'C:/plugin/CuaHelper.exe',
    platform: options.platform ?? 'win32',
    exists: options.exists ?? (() => true),
    isDirectory: options.isDirectory ?? (() => true),
    maxImageSide: options.maxImageSide,
    maxScreenshotBytes: options.maxScreenshotBytes,
    storage,
    now: options.now,
    overlayFeedback: options.overlayFeedback,
    actionFrame: options.actionFrame,
    publishPanelState: options.publishPanelState,
    createClient: (config) => {
      capturedOptions = config
      return options.createClient ? options.createClient(config) : helper
    },
  })
  const tools = new Map(
    buildComputerUseTools(z, (definition) => definition, service).map((tool) => [tool.name, tool]),
  )
  function contextFor(sessionId = 'sess-1'): PluginToolContext {
    return {
      sessionId,
      cwd: 'C:\\work',
      signal: new AbortController().signal,
      dialogs: {
        approve: async (request: PluginApprovalRequest) =>
          options.approve ? options.approve(request) : { outcome: 'approved' as const, remember: false },
      },
    } as unknown as PluginToolContext
  }
  async function call(
    name: string,
    args: Record<string, unknown>,
    ctx = contextFor(),
  ): Promise<CallToolResult> {
    const tool: PluginToolDefinition | undefined = tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.handler(args, ctx)
  }
  return { helper, service, tools, call, contextFor, clientOptions: () => capturedOptions, storage }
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
      'cua_annotate',
      'cua_watch',
      'cua_move',
      'cua_toggle_mouse',
      'cua_key_event',
      'cua_show',
      'cua_list_actions',
      'cua_perform_action',
      'cua_select_text',
    ])
    expect(tools.get('cua_list_windows')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_observe')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_screenshot')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_watch')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_list_actions')?.annotations?.readOnlyHint).toBe(true)
    expect(tools.get('cua_click')?.annotations).toBeUndefined()
    expect(tools.get('cua_move')?.annotations).toBeUndefined()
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
      owner: 'sess-1',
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
      owner: 'sess-1',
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
      owner: 'sess-1',
      button: 'left',
      durationMs: 250,
    })

    const scrolled = await call('cua_scroll', { dy: 2, at_x: 50, at_y: 60 })
    expect(scrolled.isError).toBeFalsy()
    expect(helper.last('scroll').params).toEqual({
      windowId: 'w1',
      owner: 'sess-1',
      dx: undefined,
      dy: 2,
      at: { captureId: 'c9', x: 50, y: 60 },
    })

    const typed = await call('cua_type', { text: 'hello world' })
    expect(typed.isError).toBeFalsy()
    expect(helper.last('typeText').params).toEqual({ windowId: 'w1', text: 'hello world', owner: 'sess-1' })

    const key = await call('cua_key', { chord: 'ctrl+a' })
    expect(key.isError).toBeFalsy()
    expect(helper.last('pressKey').params).toEqual({ windowId: 'w1', chord: 'ctrl+a', owner: 'sess-1' })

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

  it('rejects invalid arguments before prompting or calling the helper', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const helper = new FakeHelper()
    const { call } = setup({ helper, approve, isDirectory: (path) => path === 'C:\\Tools' })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    await call('cua_observe', { window_id: 'w1' })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(helper.calls.some((entry) => entry.method === 'observe')).toBe(true)

    const invalid: Array<[string, Record<string, unknown>, string]> = [
      ['cua_click', { element_id: 'e1', count: 4 }, 'INVALID_ARGUMENT'],
      ['cua_scroll', { dx: 51 }, 'INVALID_ARGUMENT'],
      ['cua_scroll', {}, 'INVALID_ARGUMENT'],
      ['cua_type', { text: '' }, 'INVALID_ARGUMENT'],
      ['cua_key', { chord: 'ctrl' }, 'INVALID_ARGUMENT'],
      ['cua_key', { chord: 'hyper+a' }, 'UNSUPPORTED'],
      ['cua_launch', { path: 'C:\\Tools\\app.exe', args: Array.from({ length: 65 }, () => 'x') }, 'INVALID_ARGUMENT'],
      ['cua_launch', { path: 'C:\\Tools\\app.exe', cwd: 'relative\\dir' }, 'INVALID_ARGUMENT'],
      ['cua_launch', { path: 'C:\\Tools\\app.exe', cwd: 'C:\\Missing' }, 'INVALID_ARGUMENT'],
    ]
    for (const [tool, args, code] of invalid) {
      const result = await call(tool, args)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(`${code}:`)
    }
    expect(approve).toHaveBeenCalledTimes(1)
    expect(helper.calls.some((entry) => ['click', 'scroll', 'typeText', 'pressKey', 'launchApp'].includes(entry.method))).toBe(false)

    const fresh = setup({ approve: vi.fn() })
    const fractional = await fresh.call('cua_observe', { window_id: 'w1', max_nodes: 1.5 })
    expect(fractional.isError).toBe(true)
    expect(textOf(fractional)).toContain('INVALID_ARGUMENT')
    const huge = await fresh.call('cua_observe', { window_id: 'w1', max_nodes: 3_000_000_000 })
    expect(huge.isError).toBe(true)
    expect(textOf(huge)).toContain('INVALID_ARGUMENT')
    expect(fresh.helper.calls).toHaveLength(0)
  })

  it('resets cached targets when the helper process is replaced', async () => {
    const helper = new FakeHelper()
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.1.0',
      pid: 100,
      arch: 'x64',
      osBuild: 26300,
      capabilities: { interactiveDesktop: true, uia: true, capture: 'wgc', input: 'sendInput' },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    const { call, service } = setup({ helper })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    await call('cua_observe', { window_id: 'w1' })
    expect(service.status('sess-1')).toMatchObject({ windowId: 'w1', appName: 'Editor' })

    helper.info = { ...helper.info, pid: 200 }
    expect(service.status('sess-1')).toMatchObject({
      appId: null,
      appName: null,
      windowId: null,
      windowTitle: null,
      snapshotId: null,
      captureId: null,
    })
    const click = await call('cua_click', { element_id: 'e1' })
    expect(click.isError).toBe(true)
    expect(textOf(click)).toContain('NO_ACTIVE_WINDOW')
  })

  it('records the active window application name on activity entries', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: params.windowId === 'w2' ? 'Second' : 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.click = () => ({ clicked: true })
    helper.responses.launchApp = () => ({ pid: 123, path: 'C:\\Tools\\app.exe' })
    const lastAppName = () => service.status('sess-1').activity.at(-1)?.appName

    await call('cua_list_windows', {})
    expect(lastAppName()).toBeUndefined()

    await call('cua_observe', { window_id: 'w1' })
    expect(lastAppName()).toBe('Editor')

    await call('cua_list_windows', {})
    expect(lastAppName()).toBe('Editor')

    await call('cua_click', {})
    expect(service.status('sess-1').activity.at(-1)).toMatchObject({ tool: 'cua_click', ok: false, appName: 'Editor' })

    await call('cua_observe', { window_id: 'w2' })
    expect(lastAppName()).toBe('Second')

    await call('cua_launch', { path: 'C:\\Tools\\app.exe' })
    expect(lastAppName()).toBe('Second')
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
        commandId: 'computer-use.claude-react-web.rpc',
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
          commandId: 'computer-use.claude-react-web.rpc',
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

  it('lists and revokes session grants through the session RPC', async () => {
    const helper = new FakeHelper()
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    const { service, call } = setup({ helper })
    await call('cua_observe', { window_id: 'w1' })
    const rpc = createComputerUseRpc(service)
    const signal = new AbortController().signal
    const invoke = (op: string, params?: unknown) => rpc(
      {
        invocationId: 'inv',
        commandId: 'computer-use.claude-react-web.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        session: { provider: 'native', cwd: 'C:\\work' },
        op,
        ...(params !== undefined ? { params } : {}),
      } as never,
      { signal },
    )
    const dataOf = async (op: string, params?: unknown): Promise<unknown> => {
      const result = await invoke(op, params)
      if (result.type !== 'notification' || result.content?.kind !== 'text') {
        throw new Error('expected text notification')
      }
      return JSON.parse(result.content.text)
    }

    const apps = await dataOf('sessionApps') as Array<{ id: string; name: string; always: boolean }>
    expect(apps).toMatchObject([{ name: 'Editor', always: false }])
    const appId = apps[0].id

    await expect(dataOf('revokeSession', { appId })).resolves.toEqual({ ok: true, changed: true })
    await expect(dataOf('sessionApps')).resolves.toEqual([])
    expect(service.status('sess-1')).toMatchObject({ appId: null, windowId: null, snapshotId: null })
    await expect(invoke('revokeSession', {})).rejects.toThrow(/appId is required/)
  })

  it('separates packaged apps sharing a frame host and formats owner window ids', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const helper = new FakeHelper()
    const { call, service } = setup({ helper, approve })
    const frameHost = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    helper.responses.listWindows = () => ({
      windows: [
        {
          windowId: 'w1',
          title: 'Calculator',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
          pid: 42,
        },
        {
          windowId: 'w2',
          title: 'Notepad',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          aumid: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
          pid: 43,
        },
        {
          windowId: 'w3',
          title: 'Dialog',
          processName: 'Editor.exe',
          executablePath: 'C:\\Apps\\Editor.exe',
          ownerWindowId: 'w2',
          pid: 44,
        },
      ],
    })
    helper.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: 'Window',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    const listed = await call('cua_list_windows', {})
    expect(textOf(listed)).toContain('owner=w2')

    await call('cua_observe', { window_id: 'w1' })
    await call('cua_observe', { window_id: 'w2' })
    expect(approve).toHaveBeenCalledTimes(2)
    expect(approve.mock.calls[0][0].title).toMatchObject({
      en: 'Allow computer use to read, capture, and control "Microsoft.WindowsCalculator"?',
    })
    expect(approve.mock.calls[1][0].title).toMatchObject({
      en: 'Allow computer use to read, capture, and control "Microsoft.WindowsNotepad"?',
    })
    expect(await service.sessionApps('sess-1')).toHaveLength(2)
  })

  it('inherits the owner identity for unidentified owned dialogs and refuses unidentified frame-host windows', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const helper = new FakeHelper()
    const { call, service } = setup({ helper, approve })
    const frameHost = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    helper.responses.listWindows = () => ({
      windows: [
        {
          windowId: 'w1',
          title: 'Calculator',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
          pid: 42,
        },
        {
          windowId: 'w2',
          title: 'Calculator dialog',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          ownerWindowId: 'w1',
          pid: 43,
        },
        {
          windowId: 'w3',
          title: 'Mystery frame',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          pid: 44,
        },
        {
          windowId: 'w4',
          title: 'Cycle A',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          ownerWindowId: 'w5',
          pid: 45,
        },
        {
          windowId: 'w5',
          title: 'Cycle B',
          processName: 'ApplicationFrameHost.exe',
          executablePath: frameHost,
          ownerWindowId: 'w4',
          pid: 46,
        },
      ],
    })
    helper.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: 'Window',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    await call('cua_observe', { window_id: 'w1' })
    const appId = service.status('sess-1').appId
    await call('cua_observe', { window_id: 'w2' })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(service.status('sess-1').appId).toBe(appId)

    const mystery = await call('cua_observe', { window_id: 'w3' })
    expect(mystery.isError).toBe(true)
    expect(textOf(mystery)).toContain('APP_IDENTITY_UNAVAILABLE')
    const cycle = await call('cua_observe', { window_id: 'w4' })
    expect(cycle.isError).toBe(true)
    expect(textOf(cycle)).toContain('APP_IDENTITY_UNAVAILABLE')
    expect(approve).toHaveBeenCalledTimes(1)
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

  it('asks approval before observing and never calls the helper when denied', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'denied', remember: false }))
    const { helper, call } = setup({ approve })
    const result = await call('cua_observe', { window_id: 'w1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('APP_ACCESS_DENIED')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve.mock.calls[0][0]).toMatchObject({
      remember: true,
      subject: { name: 'Editor', detail: 'C:\\Apps\\Editor.exe' },
    })
    expect(helper.calls.some((helperCall) => helperCall.method === 'observe')).toBe(false)
  })

  it('reuses a session grant, separates sessions, and does not prompt for listing', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    const { helper, call, contextFor } = setup({ approve })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    await call('cua_list_windows', {})
    expect(approve).not.toHaveBeenCalled()
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_observe', { window_id: 'w1' })
    expect(approve).toHaveBeenCalledTimes(1)
    await call('cua_observe', { window_id: 'w1' }, contextFor('sess-2'))
    expect(approve).toHaveBeenCalledTimes(2)
  })

  it('auto-allows another session after an always approval and passes helper icons', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: true }))
    const { helper, call, contextFor } = setup({ approve })
    helper.responses.appIcon = (params) => ({
      icon: params.path === 'C:\\Apps\\Editor.exe' ? 'data:image/png;base64,AA==' : null,
    })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    await call('cua_observe', { window_id: 'w1' })
    expect(approve.mock.calls[0][0].subject).toMatchObject({ icon: 'data:image/png;base64,AA==' })
    await call('cua_observe', { window_id: 'w1' }, contextFor('sess-2'))
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('omits remember for a weak process-only identity', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    const { helper, call } = setup({ approve })
    helper.responses.listWindows = () => ({
      windows: [{ windowId: 'w1', title: 'Editor', processName: 'editor.exe', pid: 42 }],
    })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    await call('cua_observe', { window_id: 'w1' })
    expect(approve.mock.calls[0][0]).toMatchObject({
      remember: false,
      subject: { name: 'editor' },
    })
    expect(approve.mock.calls[0][0].subject).not.toHaveProperty('detail')
  })

  it('prompts with launch wording, skips the spawn when denied, and skips invalid paths', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'denied', remember: false }))
    const { helper, call } = setup({ approve })
    const denied = await call('cua_launch', { path: 'C:\\Tools\\app.exe' })
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('APP_ACCESS_DENIED')
    expect(approve.mock.calls[0][0].title).toMatchObject({
      en: 'Allow computer use to launch and control "app"?',
    })
    expect(approve.mock.calls[0][0].subject).toEqual({
      name: 'app',
      detail: 'C:\\Tools\\app.exe',
    })
    expect(helper.calls.some((helperCall) => helperCall.method === 'launchApp')).toBe(false)

    const relative = await call('cua_launch', { path: 'app.exe' })
    expect(relative.isError).toBe(true)
    expect(textOf(relative)).toContain('INVALID_ARGUMENT')
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('maps unavailable dialogs to APP_APPROVAL_UNAVAILABLE without observing', async () => {
    const { helper, call } = setup({ approve: async () => ({ outcome: 'unavailable', reason: 'no session' }) })
    const result = await call('cua_observe', { window_id: 'w1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('APP_APPROVAL_UNAVAILABLE')
    expect(helper.calls.some((helperCall) => helperCall.method === 'observe')).toBe(false)
  })

  it('reports APP_IDENTITY_UNAVAILABLE for a window with no process metadata', async () => {
    const approve = vi.fn()
    const { helper, call } = setup({ approve })
    helper.responses.listWindows = () => ({
      windows: [{ windowId: 'w1', title: 'Mystery', pid: 42 }],
    })
    const refreshed = await call('cua_observe', { window_id: 'w1' })
    expect(refreshed.isError).toBe(true)
    expect(textOf(refreshed)).toContain('APP_IDENTITY_UNAVAILABLE')
    const cached = await call('cua_observe', { window_id: 'w1' })
    expect(cached.isError).toBe(true)
    expect(textOf(cached)).toContain('APP_IDENTITY_UNAVAILABLE')
    expect(approve).not.toHaveBeenCalled()
    expect(helper.calls.some((helperCall) => helperCall.method === 'observe')).toBe(false)
  })

  it('clears the active target when a lease loses access during an operation', async () => {
    const storage = memoryStorage()
    const { helper, call, service } = setup({ storage })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.click = async () => {
      const doc = storage.doc()!
      const record = doc.apps[Object.keys(doc.apps)[0]]
      await storage.set('global', 'permissions.v1', {
        ...doc,
        apps: { ...doc.apps, [record.id]: { ...record, sessions: {}, revoked: record.revoked + 1 } },
      })
      return { clicked: true }
    }
    await call('cua_observe', { window_id: 'w1' })
    const result = await call('cua_click', { element_id: 'e1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('APP_ACCESS_REVOKED')
    expect(service.status('sess-1')).toMatchObject({ windowId: null, snapshotId: null, appId: null })
  })

  it('clears cached targets in every session when another host persistent-denies the app', async () => {
    const storage = memoryStorage()
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const { helper, call, contextFor, service } = setup({ storage, approve })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_observe', { window_id: 'w1' }, contextFor('sess-2'))
    const appId = service.status('sess-1').appId
    expect(appId).toBeTruthy()
    expect(service.status('sess-2').windowId).toBe('w1')

    const doc = storage.doc()!
    const record = doc.apps[appId!]
    await storage.set('global', 'permissions.v1', {
      ...doc,
      apps: {
        ...doc.apps,
        [appId!]: { ...record, always: false, alwaysDeny: true, revoked: record.revoked + 1, sessions: {} },
      },
    })

    const denied = await call('cua_observe', { window_id: 'w1' }, contextFor('sess-3'))
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('APP_ACCESS_DENIED')
    expect(service.status('sess-1')).toMatchObject({ appId: null, windowId: null, snapshotId: null })
    expect(service.status('sess-2')).toMatchObject({ appId: null, windowId: null, snapshotId: null })
  })

  it('clears the active target when a session grant is revoked', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    const { helper, call, service } = setup({ approve })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })

    await call('cua_observe', { window_id: 'w1' })
    const appId = service.status('sess-1').appId
    expect(appId).toBeTruthy()
    expect(await service.revokeSession('sess-1', appId!)).toBe(true)
    expect(service.status('sess-1')).toMatchObject({
      appId: null,
      appName: null,
      windowId: null,
      snapshotId: null,
    })
    const click = await call('cua_click', { element_id: 'e1' })
    expect(click.isError).toBe(true)
    expect(textOf(click)).toContain('NO_ACTIVE_WINDOW')
  })
  it('filters and projects windows and elements with data selectors', async () => {
    const { helper, call } = setup({})
    const filtered = await call('cua_list_windows', {
      query: { where: [{ field: 'processName', op: 'eq', value: 'Second.exe' }] },
    })
    expect(filtered.isError).toBeFalsy()
    expect(textOf(filtered)).toContain('w2 "Second"')
    expect(textOf(filtered)).not.toContain('w1 "Editor"')

    const before = helper.calls.length
    const invalid = await call('cua_list_windows', {
      query: { where: [{ field: 'bogus', op: 'eq', value: 'x' }] },
    })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toContain('INVALID_ARGUMENT')
    expect(helper.calls.length).toBe(before)

    helper.responses.observe = () => ({
      snapshotId: 's3',
      windowId: 'w1',
      title: 'Editor',
      nodeCount: 5,
      matchedCount: 1,
      truncated: false,
      elements: [{ elementId: 'e2', parentId: 'e1', role: 'Button', name: 'Click Me' }],
    })
    const observed = await call('cua_observe', {
      window_id: 'w1',
      query: { where: [{ field: 'role', op: 'eq', value: 'Button' }] },
      fields: ['role', 'name'],
      detail: 'minimal',
    })
    expect(observed.isError).toBeFalsy()
    expect(textOf(observed)).toContain('5 nodes · 1 matched')
    expect(helper.last('observe').params).toMatchObject({
      windowId: 'w1',
      query: { where: [{ field: 'role', op: 'eq', value: 'Button' }] },
      fields: ['role', 'name'],
      detail: 'minimal',
    })
  })

  it('keeps captures addressable by capture_id within the active window and rejects stale ids', async () => {
    const { helper, call, service } = setup({})
    let seq = 0
    helper.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = () => {
      seq += 1
      return {
        captureId: 'c' + seq,
        windowId: 'w1',
        mimeType: 'image/png',
        data: 'aGVsbG8=',
        pixelWidth: 400,
        pixelHeight: 300,
        windowWidth: 800,
        windowHeight: 600,
        scale: 0.5,
        capturedAt: seq,
        preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
      }
    }
    helper.responses.click = () => ({ clicked: true })
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    await call('cua_screenshot', {})
    expect((await call('cua_click', { x: 5, y: 6, capture_id: 'c1' })).isError).toBeFalsy()
    expect(helper.last('click').params.target).toEqual({ captureId: 'c1', x: 5, y: 6 })
    const unknown = await call('cua_click', { x: 5, y: 6, capture_id: 'c404' })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('STALE_SNAPSHOT')
    expect(service.status('sess-1').captureId).toBe('c2')
    expect(service.preview('sess-1', 'c1')).toBeNull()
    expect(service.preview('sess-1', 'c2')).toMatchObject({ data: 'cHJldmlldw==' })
  })

  it('publishes coalesced panel state without preview bytes and serves preview by captureId', async () => {
    const published: PanelStreamState[] = []
    const { helper, call, service } = setup({ publishPanelState: (_s, state) => published.push(state) })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = () => ({
      captureId: 'c7',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'aGVsbG8=',
      pixelWidth: 400,
      pixelHeight: 300,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.5,
      capturedAt: 99,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
    })
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    await vi.waitFor(() => expect(published.length).toBeGreaterThan(0))
    const last = published[published.length - 1]
    expect(last.status.captureId).toBe('c7')
    expect(last.status.previewRef).toMatchObject({ captureId: 'c7', mimeType: 'image/jpeg', width: 200, height: 150 })
    expect('preview' in last.status).toBe(false)
    expect(JSON.stringify(last)).not.toContain('cHJldmlldw==')
    expect(last.sessionApps).toHaveLength(1)
    const rpc = createComputerUseRpc(service)
    const result = await rpc(
      {
        invocationId: 'inv',
        commandId: 'computer-use.claude-react-web.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        op: 'preview',
        params: { captureId: 'c7' },
      } as never,
      { signal: new AbortController().signal },
    )
    const previewJson = result.type === 'notification' && result.content?.kind === 'text' ? result.content.text : 'null'
    expect(JSON.parse(previewJson)).toMatchObject({ data: 'cHJldmlldw==' })
  })

  it('reports structured capability diagnostics and records tool failures', async () => {
    const { helper, call, service } = setup({})
    const unknown = service.status('sess-1').diagnostics ?? []
    expect(unknown.find((item) => item.id === 'helper')).toMatchObject({ state: 'unavailable', reason: 'HELPER_NOT_STARTED' })
    expect(unknown.find((item) => item.id === 'clipboard')).toMatchObject({ state: 'unavailable', reason: 'NOT_IMPLEMENTED' })

    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.3.0',
      pid: 100,
      arch: 'x64',
      osBuild: 19045,
      capabilities: {
        interactiveDesktop: true,
        uia: true,
        capture: 'printWindow',
        input: 'sendInput',
        windowMetadata: true,
        captureBackends: { wgc: false, printWindow: true },
        inputForegroundOnly: true,
        metadata: { aumid: true, packageFamily: true, ownerWindow: true },
      },
      environment: { sessionId: 1, integrity: 'medium', elevated: false, interactiveDesktop: true },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    const diags = service.status('sess-1').diagnostics ?? []
    expect(diags.find((item) => item.id === 'helper')).toMatchObject({ state: 'ready' })
    expect(diags.find((item) => item.id === 'capture')).toMatchObject({ state: 'degraded', reason: 'PRINTWINDOW_FALLBACK' })
    expect(diags.find((item) => item.id === 'metadata')).toMatchObject({ state: 'ready' })

    helper.responses.observe = () => {
      throw new CuaHelperError('UIA_FAILED', 'UI Automation could not read the window')
    }
    const failed = await call('cua_observe', { window_id: 'w1' })
    expect(failed.isError).toBe(true)
    const after = service.status('sess-1').diagnostics ?? []
    expect(after.find((item) => item.id === 'uia')?.lastError).toMatchObject({ code: 'UIA_FAILED' })
  })

  it('runs panel preview rules only with existing authorization and stops on revoke', async () => {
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const { helper, call, service } = setup({ approve })
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = (params) => ({
      captureId: 'c-rule',
      windowId: params.windowId,
      mimeType: 'image/png',
      data: 'aGVsbG8=',
      pixelWidth: 100,
      pixelHeight: 100,
      windowWidth: 200,
      windowHeight: 200,
      scale: 0.5,
      capturedAt: 1,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 100, height: 100 },
    })
    const rpc = createComputerUseRpc(service)
    const invoke = (op: string, params?: unknown) => rpc(
      {
        invocationId: 'inv',
        commandId: 'computer-use.claude-react-web.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        op,
        params,
      } as never,
      { signal: new AbortController().signal },
    )
    const before = await invoke('setRule', { selector: { where: [{ field: 'windowId', op: 'eq', value: 'w2' }] } })
    expect(before.type).toBe('notification')
    await vi.waitFor(() => expect(service.listRules('sess-1').some((rule) => rule.lastError === 'APP_APPROVAL_UNAVAILABLE')).toBe(true))
    expect(approve).not.toHaveBeenCalled()

    await call('cua_observe', { window_id: 'w1' })
    const approveCount = approve.mock.calls.length
    const started = await invoke('setRule', {
      selector: { where: [{ field: 'windowId', op: 'eq', value: 'w1' }] },
      intervalMs: 500,
      ttlMs: 60_000,
    })
    const rule = JSON.parse((started as { content?: { text?: string } }).content?.text ?? 'null') as { id: string; state: string }
    expect(rule.state).toBe('active')
    await vi.waitFor(() => expect(service.listRules('sess-1').find((item) => item.id === rule.id)?.lastCaptureAt).toBeTruthy())
    expect(approve.mock.calls.length).toBe(approveCount)
    const appId = service.status('sess-1').appId
    await service.revokeSession('sess-1', appId!)
    await vi.waitFor(() => expect(service.listRules('sess-1').find((item) => item.id === rule.id)?.state).toBe('stopped'))
    expect(service.listRules('sess-1').find((item) => item.id === rule.id)?.reason).toBe('revoked')
  })

  it('reports a stalled preview rule run as RULE_TIMEOUT and keeps capturing on later ticks', async () => {
    vi.useFakeTimers()
    try {
      const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
        outcome: 'approved',
        remember: false,
      }))
      const { helper, call, service } = setup({ approve })
      helper.responses.observe = () => ({
        snapshotId: 's1',
        windowId: 'w1',
        title: 'Editor',
        elements: [{ elementId: 'e1', role: 'Window' }],
        nodeCount: 1,
        truncated: false,
      })
      let stall = true
      let shots = 0
      const releaseStalled: Array<() => void> = []
      helper.responses.screenshot = (params) => {
        shots += 1
        const result = {
          captureId: `c-rule-${shots}`,
          windowId: params.windowId,
          mimeType: 'image/png',
          data: 'aGVsbG8=',
          pixelWidth: 100,
          pixelHeight: 100,
          windowWidth: 200,
          windowHeight: 200,
          scale: 0.5,
          capturedAt: 1,
          preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 100, height: 100 },
        }
        if (stall) {
          return new Promise<typeof result>((resolve) => {
            releaseStalled.push(() => resolve(result))
          })
        }
        return result
      }
      await call('cua_observe', { window_id: 'w1' })
      const rule = service.setRule('sess-1', {
        selector: { where: [{ field: 'windowId', op: 'eq', value: 'w1' }] },
        intervalMs: 1000,
        ttlMs: 60_000,
      })
      const view = () => service.listRules('sess-1').find((item) => item.id === rule.id)

      // The first run starts immediately and stalls inside the capture.
      await vi.advanceTimersByTimeAsync(10)
      expect(shots).toBe(1)
      expect(view()?.lastCaptureAt).toBeUndefined()

      // Ticks while the run is pending must not start another capture.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(shots).toBe(1)
      expect(view()?.lastError).toBeUndefined()

      // A tick past the deadline reports the stall, disowns the pending run
      // and starts a fresh one (which stalls again while the stall persists).
      await vi.advanceTimersByTimeAsync(RULE_RUN_TIMEOUT_MS - 5_010)
      expect(view()?.state).toBe('active')
      expect(view()?.lastError).toBe('RULE_TIMEOUT')
      expect(shots).toBe(2)

      // The retry is disowned the same way and a further tick captures again
      // once the stall clears; the next success clears the error.
      stall = false
      await vi.advanceTimersByTimeAsync(RULE_RUN_TIMEOUT_MS)
      expect(view()?.lastCaptureAt).toBeTypeOf('number')
      expect(view()?.lastError).toBeUndefined()
      expect(shots).toBe(3)

      // The first stalled run settling late must not rewrite the rule state
      // it no longer owns (it returns without touching lastCaptureAt/lastError).
      const settled = view()
      releaseStalled[0]?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(view()).toEqual(settled)

      // A rule stopped by the user keeps its stopped state when a normal
      // in-flight run resumes afterwards: the late result is ignored.
      stall = true
      await vi.advanceTimersByTimeAsync(1_000)
      expect(shots).toBe(4)
      service.deleteRule('sess-1', rule.id)
      const stopped = view()
      expect(stopped?.state).toBe('stopped')
      expect(stopped?.reason).toBe('user')
      releaseStalled[2]?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(view()).toEqual(stopped)
    } finally {
      vi.useRealTimers()
    }
  })

  it('annotates captures through the helper overlay and clears them per session', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.6.0',
      pid: 101,
      arch: 'x64',
      osBuild: 26300,
      capabilities: {
        interactiveDesktop: true,
        uia: true,
        capture: 'wgc',
        input: 'sendInput',
        inputForegroundOnly: true,
        dpiAwareness: 'perMonitorV2',
        inputModes: ['unicode'],
        overlay: {
          supported: true,
          kinds: ['rect', 'ellipse', 'arrow', 'line', 'text'],
          maxElements: 64,
          maxTextLength: 200,
          maxTtlMs: 60_000,
          captureExcluded: true,
        },
      },
      environment: { sessionId: 1, integrity: 'medium', elevated: false, interactiveDesktop: true, monitors: 1, primaryDpi: 96, mixedDpi: false, monitorScales: [1] },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = (params) => ({
      captureId: 'c1',
      windowId: params.windowId,
      mimeType: 'image/png',
      data: 'aGVsbG8=',
      pixelWidth: 400,
      pixelHeight: 300,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.5,
      bounds: { x: 100, y: 50, width: 800, height: 600 },
      capturedAt: 1,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
    })
    let overlaySeq = 0
    helper.responses.overlayShow = () => ({ ids: [`o${++overlaySeq}`], expiresAt: 9_999 })
    helper.responses.overlayClear = () => ({ cleared: 1 })
    let clock = 5_000
    const { call, service } = setup({ helper, now: () => clock })

    const noCapture = await call('cua_annotate', { items: [{ kind: 'rect', x: 1, y: 1, width: 10, height: 10 }] })
    expect(noCapture.isError).toBe(true)
    expect(textOf(noCapture)).toContain('OBSERVATION_REQUIRED')

    const shot = await call('cua_screenshot', { window_id: 'w1' })
    expect(shot.isError).toBeFalsy()
    const annotated = await call('cua_annotate', {
      items: [
        { kind: 'rect', x: 20, y: 10, width: 100, height: 40, color: '#ff0000', stroke_width: 5, fill: true },
        { kind: 'arrow', x1: 10, y1: 10, x2: 200, y2: 100 },
        { kind: 'text', x: 30, y: 40, text: 'click here', font_size: 20 },
      ],
      ttl_ms: 15_000,
    })
    expect(annotated.isError).toBeFalsy()
    expect(textOf(annotated)).toContain('Annotated 3 item(s) on screen for 15000 ms (ids: o1)')
    expect(helper.last('overlayShow').params).toEqual({
      ttlMs: 15_000,
      elements: [
        { kind: 'rect', x: 140, y: 70, width: 200, height: 80, color: '#ff0000', strokeWidth: 5, fill: true },
        { kind: 'arrow', x1: 120, y1: 70, x2: 500, y2: 250 },
        { kind: 'text', x: 160, y: 130, text: 'click here', fontSize: 20 },
      ],
    })
    expect(service.status('sess-1').overlay).toEqual({ supported: true, active: true, count: 1 })
    expect(service.status('sess-1').helper?.overlay?.supported).toBe(true)
    expect(service.diagnostics('sess-1').find((item) => item.id === 'overlay')).toMatchObject({ state: 'ready' })

    // Annotations count only while their own expiry is in the future.
    clock = 10_000
    expect(service.status('sess-1').overlay).toEqual({ supported: true, active: false, count: 0 })
    clock = 5_000

    const rpc = createComputerUseRpc(service)
    const cleared = await rpc(
      {
        invocationId: 'inv',
        commandId: 'computer-use.claude-react-web.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        op: 'clearOverlay',
        params: {},
      } as never,
      { signal: new AbortController().signal },
    )
    expect(cleared.type).toBe('notification')
    expect(helper.last('overlayClear').params).toEqual({ ids: ['o1'] })
    expect(service.status('sess-1').overlay).toEqual({ supported: true, active: false, count: 0 })

    const invalid = await call('cua_annotate', { items: [{ kind: 'rect', x: 1, y: 1, width: 0, height: 10 }] })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toContain('INVALID_ARGUMENT')
  })

  it('sends overlay feedback with inputs only when the helper supports overlays', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.1.0',
      pid: 101,
      arch: 'x64',
      osBuild: 26300,
      capabilities: {
        interactiveDesktop: true,
        uia: true,
        capture: 'wgc',
        input: 'sendInput',
        inputForegroundOnly: true,
        dpiAwareness: 'perMonitorV2',
        inputModes: ['unicode'],
      },
      environment: { sessionId: 1, integrity: 'medium', elevated: false, interactiveDesktop: true },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    helper.responses.screenshot = (params) => ({
      captureId: 'c1',
      windowId: params.windowId,
      mimeType: 'image/png',
      data: 'aGVsbG8=',
      pixelWidth: 400,
      pixelHeight: 300,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.5,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      capturedAt: 1,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
    })
    helper.responses.click = () => ({ clicked: true })
    const { call, service } = setup({ helper })

    await call('cua_screenshot', { window_id: 'w1' })
    await call('cua_click', { x: 10, y: 10 })
    expect(helper.last('click').params.feedback).toBeUndefined()
    expect(service.diagnostics('sess-1').find((item) => item.id === 'overlay')).toMatchObject({
      state: 'unavailable',
      reason: 'OVERLAY_UNSUPPORTED',
    })
    const unsupported = await call('cua_annotate', { items: [{ kind: 'rect', x: 1, y: 1, width: 10, height: 10 }] })
    expect(unsupported.isError).toBe(true)
    expect(textOf(unsupported)).toContain('OVERLAY_UNSUPPORTED')

    helper.info.capabilities.overlay = {
      supported: true,
      kinds: ['rect', 'ellipse', 'arrow', 'line', 'text'],
      maxElements: 64,
      maxTextLength: 200,
      maxTtlMs: 60_000,
      captureExcluded: true,
    }
    await call('cua_click', { x: 10, y: 10 })
    expect(helper.last('click').params.feedback).toBe(true)

    const disabled = setup({ helper, overlayFeedback: false })
    await disabled.call('cua_screenshot', { window_id: 'w1' })
    await disabled.call('cua_click', { x: 10, y: 10 })
    expect(helper.last('click').params.feedback).toBeUndefined()
  })

  it('tracks window display, IME state, and additive helper status fields', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.4.0',
      pid: 101,
      arch: 'x64',
      osBuild: 26300,
      capabilities: {
        interactiveDesktop: true,
        uia: true,
        capture: 'wgc',
        input: 'sendInput',
        inputForegroundOnly: true,
        dpiAwareness: 'perMonitorV2',
        inputModes: ['unicode'],
      },
      environment: {
        sessionId: 1,
        integrity: 'medium',
        elevated: false,
        interactiveDesktop: true,
        monitors: 2,
        primaryDpi: 96,
        mixedDpi: true,
        monitorScales: [1, 1.5],
      },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    let obs = 0
    helper.responses.observe = (params) => {
      obs += 1
      const base = {
        snapshotId: `s${obs}`,
        windowId: params.windowId,
        title: params.windowId === 'w2' ? 'Second' : 'Editor',
        elements: [{ elementId: 'e1', role: 'Window' }, { elementId: 'e2', role: 'Button' }],
        nodeCount: 2,
        truncated: false,
      }
      return params.windowId === 'w2' ? base : { ...base, dpi: 144, monitor: monitorA }
    }
    let shots = 0
    helper.responses.screenshot = () => {
      shots += 1
      const background = shots > 1
      return {
        captureId: background ? 'c-bg' : 'c1',
        windowId: 'w1',
        mimeType: 'image/png',
        data: 'aW1n',
        pixelWidth: 400,
        pixelHeight: 300,
        windowWidth: 800,
        windowHeight: 600,
        scale: 0.5,
        dpi: background ? 96 : 144,
        monitor: background ? monitorB : monitorA,
        capturedAt: shots,
        preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
      }
    }
    let types = 0
    helper.responses.typeText = () => {
      types += 1
      if (types === 1) {
        return {
          typed: 5,
          inputMode: 'unicode',
          keyboardLayout: '00000409',
          imeOpen: true,
          imeLikely: true,
          hint: 'IME composition is not driven by direct text injection.',
        }
      }
      return { typed: 2, inputMode: 'unicode', keyboardLayout: null, imeOpen: false, imeLikely: false, hint: '' }
    }
    const { service, call, helper: h } = setup({ helper })
    const initial = service.status('sess-1')
    expect(initial.helper).toMatchObject({ dpiAwareness: 'perMonitorV2', inputModes: ['unicode'] })
    expect(initial.display).toEqual({ monitors: 2, primaryDpi: 96, mixedDpi: true, monitorScales: [1, 1.5] })
    expect(initial.windowDisplay).toBeNull()
    expect(initial.ime).toBeNull()
    const initialDiags = initial.diagnostics ?? []
    expect(initialDiags.find((item) => item.id === 'desktop')?.detail).toBe(
      'Interactive desktop · 2 monitors (100%, 150%, mixed DPI)',
    )
    expect(initialDiags.find((item) => item.id === 'input')?.detail).toBe('sendInput (foreground only; unicode)')

    await call('cua_observe', { window_id: 'w1' })
    expect(service.status('sess-1').windowDisplay).toEqual({ dpi: 144, monitor: monitorA })

    await call('cua_screenshot', {})
    expect(service.status('sess-1').windowDisplay).toEqual({ dpi: 144, monitor: monitorA })

    // Background preview-rule captures never change the active window's display state or captures.
    const backgroundCall: CuaCall = {
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      approve: async () => ({ outcome: 'unavailable', reason: 'preview rules use existing grants' }),
    }
    await service.screenshot(backgroundCall, { windowId: 'w1', background: true })
    expect(service.status('sess-1')).toMatchObject({
      windowId: 'w1',
      snapshotId: 's1',
      captureId: 'c1',
      windowDisplay: { dpi: 144, monitor: monitorA },
    })
    expect(h.last('screenshot').params).toEqual({ windowId: 'w1', preview: true })

    const typed = await call('cua_type', { text: 'hello' })
    expect(typed.isError).toBeFalsy()
    expect(textOf(typed)).toBe('Typed 5 characters.\nIME composition is not driven by direct text injection.')
    expect(service.status('sess-1').ime).toEqual({
      inputMode: 'unicode',
      keyboardLayout: '00000409',
      imeOpen: true,
      imeLikely: true,
    })

    const typedAgain = await call('cua_type', { text: 'hi' })
    expect(textOf(typedAgain)).toBe('Typed 2 characters.')
    expect(service.status('sess-1').ime).toEqual({
      inputMode: 'unicode',
      keyboardLayout: null,
      imeOpen: false,
      imeLikely: false,
    })

    // Switching targets clears display and IME state; the new target without fields stays null.
    await call('cua_observe', { window_id: 'w2' })
    expect(service.status('sess-1')).toMatchObject({
      windowId: 'w2',
      snapshotId: 's2',
      windowDisplay: null,
      ime: null,
    })

    // A helper restart clears every cached session target and display/IME state.
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_type', { text: 'hello' })
    expect(service.status('sess-1').windowDisplay).toEqual({ dpi: 144, monitor: monitorA })
    expect(service.status('sess-1').ime?.inputMode).toBe('unicode')
    helper.info = { ...helper.info, pid: 102 }
    expect(service.status('sess-1')).toMatchObject({
      windowId: null,
      windowDisplay: null,
      ime: null,
    })
  })

  it('formats monitor and input diagnostics for varied helper capabilities', () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.4.0',
      pid: 103,
      arch: 'x64',
      osBuild: 26300,
      capabilities: {
        interactiveDesktop: true,
        uia: true,
        capture: 'wgc',
        input: 'sendInput',
        inputForegroundOnly: false,
        inputModes: ['unicode', 'keys'],
      },
      environment: {
        interactiveDesktop: true,
        monitors: 1,
        primaryDpi: 120,
        mixedDpi: false,
        monitorScales: [1.25],
      },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    const { service } = setup({ helper })
    const status = service.status('sess-1')
    expect(status.display).toEqual({ monitors: 1, primaryDpi: 120, mixedDpi: false, monitorScales: [1.25] })
    const diags = status.diagnostics ?? []
    expect(diags.find((item) => item.id === 'desktop')?.detail).toBe('Interactive desktop · 1 monitor (125%)')
    expect(diags.find((item) => item.id === 'input')?.detail).toBe('sendInput (unicode; keys)')
  })

  it('degrades cleanly for old helper responses and documents the new contract', async () => {
    const helper = new FakeHelper()
    helper.running = true
    helper.info = {
      protocol: 1,
      name: 'crw-cua-helper',
      helperVersion: '0.3.0',
      pid: 99,
      arch: 'x64',
      osBuild: 19045,
      capabilities: { interactiveDesktop: true, uia: true, capture: 'wgc', input: 'sendInput' },
      limits: { maxRequestBytes: 1024, maxResponseBytes: 1024, maxScreenshotBytes: 1024, maxImageSide: 2000 },
    }
    const { service, call, tools, helper: h } = setup({ helper })
    h.responses.listWindows = () => ({ windows: [windowFixture('w1', 'Editor', 'Editor.exe', 'C:\\Apps\\Editor.exe')] })
    h.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    h.responses.screenshot = () => ({
      captureId: 'c1',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'aW1n',
      pixelWidth: 80,
      pixelHeight: 60,
      windowWidth: 80,
      windowHeight: 60,
      scale: 1,
      capturedAt: 1,
    })
    h.responses.typeText = () => ({ typed: 3 })

    const listed = await call('cua_list_windows', {})
    const listedText = textOf(listed)
    expect(listedText).toBe('w1 "Editor" (Editor.exe pid 42) at 0,0 800x600')
    expect(listedText).not.toContain('modal')
    expect(listedText).not.toContain('rootOwner=')

    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    const typed = await call('cua_type', { text: 'abc' })
    expect(textOf(typed)).toBe('Typed 3 characters.')

    const status = service.status('sess-1')
    expect(status.helper).not.toHaveProperty('dpiAwareness')
    expect(status.helper).not.toHaveProperty('inputModes')
    expect(status.display).toBeNull()
    expect(status.windowDisplay).toBeNull()
    expect(status.ime).toBeNull()
    const diags = status.diagnostics ?? []
    expect(diags.find((item) => item.id === 'desktop')?.detail).toBe('Interactive desktop')
    expect(diags.find((item) => item.id === 'input')?.detail).toBe('sendInput (foreground only)')

    expect(tools.get('cua_list_windows')?.description).toContain('OWNED_MODAL_OPEN')
    expect(tools.get('cua_list_windows')?.description).toContain('rootOwnerWindowId')
    expect(tools.get('cua_list_windows')?.description).toContain('modal')
    expect(tools.get('cua_list_windows')?.description).toContain('display/DPI')
    expect(tools.get('cua_type')?.description).toContain('IME composition')
    expect(tools.get('cua_type')?.description).toContain('cua_set_value')
    expect(tools.get('cua_type')?.description).toContain('Clipboard paste is not available')
    expect(tools.get('cua_observe')?.description).toContain('DISPLAY_CHANGED')
    expect(tools.get('cua_screenshot')?.description).toContain('DISPLAY_CHANGED')
    const queryParam = tools.get('cua_list_windows')?.input.query as
      | { description?: string; unwrap?: () => { description?: string } }
      | undefined
    const selectorText = queryParam?.description ?? queryParam?.unwrap?.()?.description ?? ''
    expect(selectorText).toContain('rootOwnerWindowId')
    expect(selectorText).toContain('modal')
    expect(selectorText).toContain('monitor.scale')
    expect(selectorText).toContain('monitor.primary')
  })

  it('invalidates observations on DISPLAY_CHANGED while keeping the active window', async () => {
    const published: PanelStreamState[] = []
    const { helper, service, call } = setup({ publishPanelState: (_sessionId, state) => published.push(state) })
    let obs = 0
    helper.responses.observe = (params) => {
      if (params.windowId === 'w2') {
        throw new CuaHelperError('DISPLAY_CHANGED', 'The window display changed since the observation')
      }
      obs += 1
      return {
        snapshotId: `s${obs}`,
        windowId: params.windowId,
        title: 'Editor',
        dpi: 144,
        monitor: monitorA,
        elements: [{ elementId: 'e1', role: 'Window' }, { elementId: 'e2', role: 'Button', name: 'OK' }],
        nodeCount: 2,
        truncated: false,
      }
    }
    let shots = 0
    helper.responses.screenshot = () => {
      shots += 1
      return {
        captureId: `c${shots}`,
        windowId: 'w1',
        mimeType: 'image/png',
        data: 'aW1n',
        pixelWidth: 400,
        pixelHeight: 300,
        windowWidth: 800,
        windowHeight: 600,
        scale: 0.5,
        dpi: 144,
        monitor: monitorA,
        capturedAt: shots,
        preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
      }
    }
    let failDisplay = true
    helper.responses.click = () => {
      if (failDisplay) {
        failDisplay = false
        throw new CuaHelperError('DISPLAY_CHANGED', 'The window display changed since the observation', {
          previousDpi: 144,
          currentDpi: 192,
        })
      }
      return { clicked: true }
    }
    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    expect(service.status('sess-1')).toMatchObject({
      windowId: 'w1',
      windowTitle: 'Editor',
      snapshotId: 's1',
      captureId: 'c1',
      windowDisplay: { dpi: 144, monitor: monitorA },
    })

    const failed = await call('cua_click', { element_id: 'e2' })
    expect(failed.isError).toBe(true)
    expect(textOf(failed)).toContain('DISPLAY_CHANGED')
    expect(textOf(failed)).toContain('window display changed')
    const after = service.status('sess-1')
    expect(after).toMatchObject({
      windowId: 'w1',
      windowTitle: 'Editor',
      appName: 'Editor',
      snapshotId: null,
      captureId: null,
      preview: null,
      windowDisplay: null,
    })
    expect(after.appId).toBeTruthy()
    expect(service.preview('sess-1')).toBeNull()
    await vi.waitFor(() => {
      const invalidated = published.find(
        (entry) => entry.status.windowId === 'w1' && entry.status.snapshotId === null && entry.status.windowDisplay === null,
      )
      expect(invalidated).toBeTruthy()
      expect(JSON.stringify(published)).not.toContain('cHJldmlldw==')
    })

    const staleClick = await call('cua_click', { element_id: 'e2' })
    expect(staleClick.isError).toBe(true)
    expect(textOf(staleClick)).toContain('OBSERVATION_REQUIRED')
    const stalePoint = await call('cua_click', { x: 5, y: 6 })
    expect(stalePoint.isError).toBe(true)
    expect(textOf(stalePoint)).toContain('OBSERVATION_REQUIRED')

    await call('cua_observe', { window_id: 'w1' })
    await call('cua_screenshot', {})
    expect(service.status('sess-1')).toMatchObject({ snapshotId: 's2', captureId: 'c2' })
    const reObservedClick = await call('cua_click', { element_id: 'e2' })
    expect(reObservedClick.isError).toBeFalsy()

    // A display change reported for a different window keeps the active window's state.
    const otherWindow = await call('cua_observe', { window_id: 'w2' })
    expect(otherWindow.isError).toBe(true)
    expect(textOf(otherWindow)).toContain('DISPLAY_CHANGED')
    expect(service.status('sess-1')).toMatchObject({ windowId: 'w1', snapshotId: 's2', captureId: 'c2' })

    // Every dispatchForState path (here pressKey) applies the same invalidation.
    helper.responses.pressKey = () => {
      throw new CuaHelperError('DISPLAY_CHANGED', 'The window display changed since the observation')
    }
    const keyFailed = await call('cua_key', { chord: 'enter' })
    expect(keyFailed.isError).toBe(true)
    expect(service.status('sess-1')).toMatchObject({
      windowId: 'w1',
      snapshotId: null,
      captureId: null,
      windowDisplay: null,
    })
    const diags = service.status('sess-1').diagnostics ?? []
    expect(diags.every((item) => item.lastError?.code !== 'DISPLAY_CHANGED')).toBe(true)
  })

  it('surfaces OWNED_MODAL_OPEN with message and details without resetting the target', async () => {
    const { helper, service, call } = setup({})
    helper.responses.observe = () => ({
      snapshotId: 's1',
      windowId: 'w1',
      title: 'Editor',
      elements: [{ elementId: 'e1', role: 'Window' }],
      nodeCount: 1,
      truncated: false,
    })
    const modalError = () => new CuaHelperError(
      'OWNED_MODAL_OPEN',
      'The window is blocked by a visible modal dialog w9; operate that dialog instead.',
      { popupWindowId: 'w9' },
    )
    helper.responses.click = () => {
      throw modalError()
    }
    await call('cua_observe', { window_id: 'w1' })
    const result = await call('cua_click', { element_id: 'e1' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('OWNED_MODAL_OPEN')
    expect(textOf(result)).toContain('w9')
    expect(service.status('sess-1')).toMatchObject({ windowId: 'w1', snapshotId: 's1' })

    const error = await service.click(
      {
        sessionId: 'sess-1',
        signal: new AbortController().signal,
        approve: async () => ({ outcome: 'unavailable', reason: 'no dialog' }),
      },
      { elementId: 'e1' },
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CuaHelperError)
    expect(error).toMatchObject({
      code: 'OWNED_MODAL_OPEN',
      message: 'The window is blocked by a visible modal dialog w9; operate that dialog instead.',
      details: { popupWindowId: 'w9' },
    })
    expect(service.status('sess-1')).toMatchObject({ windowId: 'w1', snapshotId: 's1' })

    // WINDOW_CHANGED behavior is unchanged: it does not clear observations here.
    helper.responses.click = () => {
      throw new CuaHelperError('WINDOW_CHANGED', 'The window bounds changed since the screenshot')
    }
    const moved = await call('cua_click', { element_id: 'e1' })
    expect(moved.isError).toBe(true)
    expect(service.status('sess-1')).toMatchObject({ windowId: 'w1', snapshotId: 's1' })
    const diags = service.status('sess-1').diagnostics ?? []
    expect(diags.every((item) => item.lastError?.code !== 'OWNED_MODAL_OPEN')).toBe(true)
  })

  it('filters and formats modal dialogs, root owners, and monitor metadata', async () => {
    const { helper, call } = setup({})
    helper.responses.listWindows = () => ({
      windows: [
        {
          windowId: 'w1',
          title: 'Editor',
          processName: 'Editor.exe',
          executablePath: 'C:\\Apps\\Editor.exe',
          pid: 42,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          rootOwnerWindowId: null,
          modal: false,
          dpi: 96,
          monitor: monitorB,
        },
        {
          windowId: 'w2',
          title: 'Modal dialog',
          processName: 'Editor.exe',
          executablePath: 'C:\\Apps\\Editor.exe',
          pid: 42,
          ownerWindowId: 'w1',
          rootOwnerWindowId: 'w1',
          modal: true,
          dpi: 144,
          monitor: monitorA,
        },
        {
          windowId: 'w3',
          title: 'Popup',
          processName: 'Editor.exe',
          executablePath: 'C:\\Apps\\Editor.exe',
          pid: 42,
          ownerWindowId: 'w1',
          rootOwnerWindowId: 'w0',
          modal: false,
        },
      ],
    })
    const listed = await call('cua_list_windows', {})
    const text = textOf(listed)
    expect(text).toContain('w1 "Editor" (Editor.exe pid 42) at 0,0 800x600')
    expect(text).toContain('w2 "Modal dialog" (Editor.exe pid 42) owner=w1 modal')
    expect(text).not.toMatch(/^w2 .*rootOwner=/m)
    expect(text).toContain('w3 "Popup" (Editor.exe pid 42) owner=w1 rootOwner=w0')
    expect(text).not.toMatch(/^w1 .*modal/m)
    expect(text).not.toMatch(/^w1 .*rootOwner/m)

    const modals = await call('cua_list_windows', {
      query: { where: [{ field: 'modal', op: 'eq', value: true }] },
    })
    expect(textOf(modals)).toContain('w2 "Modal dialog"')
    expect(textOf(modals)).not.toContain('w1 "Editor"')
    const byRoot = await call('cua_list_windows', {
      query: { where: [{ field: 'rootOwnerWindowId', op: 'eq', value: 'w0' }] },
    })
    expect(textOf(byRoot)).toContain('w3 "Popup"')
    expect(textOf(byRoot)).not.toContain('w2 "Modal dialog"')
    const byScale = await call('cua_list_windows', {
      query: { where: [{ field: 'monitor.scale', op: 'eq', value: 1.5 }] },
    })
    expect(textOf(byScale)).toContain('w2 "Modal dialog"')
    expect(textOf(byScale)).not.toContain('w1 "Editor"')
    const byPrimary = await call('cua_list_windows', {
      query: { where: [{ field: 'monitor.primary', op: 'eq', value: true }] },
    })
    expect(textOf(byPrimary)).toContain('w2 "Modal dialog"')

    const callsBefore = helper.calls.length
    const unknown = await call('cua_list_windows', {
      query: { where: [{ field: 'monitor.bogus', op: 'eq', value: 1 }] },
    })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('INVALID_ARGUMENT')
    expect(helper.calls.length).toBe(callsBefore)
  })
})