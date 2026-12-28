import * as z from 'zod'
import { describe, expect, it, vi } from 'vitest'
import type {
  CallToolResult,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginToolContext,
  PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import { ComputerUseService, type HelperClient } from '../src/computer-use-service.js'
import {
  CuaHelperError,
  type CuaHelperCallOptions,
  type CuaHelperHelloResult,
} from '../src/helper-client.js'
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

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length
  }

  last(method: string): RecordedCall {
    const matches = this.calls.filter((call) => call.method === method)
    if (matches.length === 0) throw new Error(`no recorded ${method}`)
    return matches[matches.length - 1]
  }
}

function helloInfo(options: { extras?: boolean } = {}): CuaHelperHelloResult {
  const extras = options.extras !== false
  return {
    protocol: 1,
    name: 'crw-cua-helper',
    helperVersion: '0.7.0',
    pid: 100,
    arch: 'x64',
    osBuild: 19045,
    capabilities: {
      interactiveDesktop: true,
      uia: true,
      capture: 'wgc',
      input: 'sendInput',
      ...(extras
        ? {
            inputExtras: {
              mouseMove: true,
              toggleMouse: true,
              keyEvent: true,
              holdMs: true,
              relative: true,
              show: true,
            },
            uiaExtras: { diff: true, actions: true },
          }
        : {}),
    },
    limits: { maxRequestBytes: 1024 * 1024, maxResponseBytes: 16 * 1024 * 1024, maxScreenshotBytes: 4_718_592, maxImageSide: 2000 },
  }
}

function textOf(result: CallToolResult): string {
  const block = result.content[0]
  if (!block || block.type !== 'text') throw new Error('expected text content')
  return block.text
}

function setup(options: {
  helper?: FakeHelper
  approve?: (request: PluginApprovalRequest) => Promise<PluginApprovalResult> | PluginApprovalResult
} = {}) {
  const helper = options.helper ?? new FakeHelper()
  const approve = vi.fn(options.approve ?? (async (): Promise<PluginApprovalResult> => ({
    outcome: 'approved',
    remember: false,
  })))
  if (!helper.responses.listWindows) {
    helper.responses.listWindows = () => ({
      windows: [
        {
          windowId: 'w1',
          title: 'Editor',
          processName: 'Editor.exe',
          executablePath: 'C:\\Apps\\Editor.exe',
          pid: 42,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        },
        {
          windowId: 'w2',
          title: 'Second',
          processName: 'Second.exe',
          executablePath: 'C:\\Apps\\Second.exe',
          pid: 43,
          bounds: { x: 10, y: 10, width: 640, height: 480 },
        },
      ],
    })
  }
  if (!helper.responses.appIcon) helper.responses.appIcon = () => ({ icon: null })
  if (!helper.responses.observe) {
    helper.responses.observe = (params) => ({
      snapshotId: 's1',
      windowId: params.windowId,
      title: 'Editor',
      width: 800,
      height: 600,
      nodeCount: 2,
      matchedCount: 2,
      truncated: false,
      elements: [
        { elementId: 'e1', role: 'Window', name: 'Editor' },
        { elementId: 'e2', role: 'Button', name: 'OK', enabled: true },
      ],
    })
  }
  if (!helper.responses.screenshot) {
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
      capturedAt: 12345,
    })
  }
  const service = new ComputerUseService({
    helperPath: 'C:/plugin/CuaHelper.exe',
    platform: 'win32',
    exists: () => true,
    isDirectory: () => true,
    createClient: () => helper,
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
        approve: async (request: PluginApprovalRequest) => approve(request),
      },
    } as unknown as PluginToolContext
  }
  async function call(name: string, args: Record<string, unknown>, ctx = contextFor()): Promise<CallToolResult> {
    const tool: PluginToolDefinition | undefined = tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.handler(args, ctx)
  }
  return { helper, service, tools, call, contextFor, approve }
}

describe('input primitives and UIA depth', () => {
  it('moves the pointer, validates relative points, and gates old helpers', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.mouseMove = (params) => ({
      moved: true,
      x: params.target && typeof (params.target as { relative?: boolean }).relative === 'boolean' ? 999 : 42,
      y: 17,
      held: [],
    })
    const h = setup({ helper })
    await h.call('cua_observe', { window_id: 'w1' })
    await h.call('cua_screenshot', {})
    const moved = await h.call('cua_move', { x: 10, y: 20 })
    expect(moved.isError).toBeFalsy()
    expect(textOf(moved)).toContain('Moved pointer to (42,17).')
    expect(helper.last('mouseMove').params).toEqual({
      windowId: 'w1',
      target: { captureId: 'c1', x: 10, y: 20 },
      owner: 'sess-1',
    })

    const relative = await h.call('cua_move', { x: 500, y: 999, relative: true })
    expect(relative.isError).toBeFalsy()
    expect(helper.last('mouseMove').params.target).toEqual({
      captureId: 'c1',
      x: 500,
      y: 999,
      relative: true,
    })

    const outOfRange = await h.call('cua_move', { x: 1000, y: 0, relative: true })
    expect(outOfRange.isError).toBe(true)
    expect(textOf(outOfRange)).toContain('INVALID_ARGUMENT')
    const withElement = await h.call('cua_move', { element_id: 'e2', relative: true })
    expect(withElement.isError).toBe(true)
    expect(textOf(withElement)).toContain('relative is only valid for point targets')

    // Old helper: new primitive refused before any helper call.
    const old = new FakeHelper()
    old.info = helloInfo({ extras: false })
    const o = setup({ helper: old })
    await o.call('cua_observe', { window_id: 'w1' })
    await o.call('cua_screenshot', {})
    const unsupported = await o.call('cua_move', { x: 10, y: 20 })
    expect(unsupported.isError).toBe(true)
    expect(textOf(unsupported)).toContain('UNSUPPORTED')
    expect(old.count('mouseMove')).toBe(0)
  })

  it('holds mouse buttons and keys across calls, reports them, and releases on revoke', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.toggleMouse = (params) => ({
      toggled: true,
      button: params.button,
      state: params.state,
      held: params.state === 'down' ? ['left button'] : [],
    })
    helper.responses.sendKeyEvent = (params) => ({
      sent: true,
      key: params.key,
      state: params.state,
      held: params.state === 'down' ? ['shift'] : [],
    })
    helper.responses.releaseHeld = () => ({ released: ['shift'], held: [] })
    const h = setup({ helper })
    await h.call('cua_observe', { window_id: 'w1' })

    const down = await h.call('cua_toggle_mouse', { button: 'left', state: 'down' })
    expect(down.isError).toBeFalsy()
    expect(textOf(down)).toBe('Mouse button left down.\nHeld down: left button.')
    expect(helper.last('toggleMouse').params).toEqual({
      windowId: 'w1',
      button: 'left',
      state: 'down',
      owner: 'sess-1',
    })
    expect(h.service.heldInputs('sess-1')).toEqual(['left button'])
    expect(h.service.status('sess-1').heldInputs).toEqual(['left button'])

    const up = await h.call('cua_toggle_mouse', { state: 'up' })
    expect(up.isError).toBeFalsy()
    expect(textOf(up)).toBe('Mouse button left up.')
    expect(h.service.heldInputs('sess-1')).toEqual([])

    const keyDown = await h.call('cua_key_event', { key: 'shift', state: 'down' })
    expect(keyDown.isError).toBeFalsy()
    expect(textOf(keyDown)).toBe('Key shift down.\nHeld down: shift.')
    expect(helper.last('sendKeyEvent').params).toEqual({
      windowId: 'w1',
      key: 'shift',
      state: 'down',
      owner: 'sess-1',
    })

    helper.responses.toggleMouse = () => {
      throw new CuaHelperError('INPUT_BUSY', 'This mouse button is already held')
    }
    const busy = await h.call('cua_toggle_mouse', { button: 'left', state: 'down' })
    expect(busy.isError).toBe(true)
    expect(textOf(busy)).toContain('INPUT_BUSY')

    const appId = h.service.status('sess-1').appId
    expect(appId).toBeTruthy()
    await h.service.revokeSession('sess-1', appId as string)
    await Promise.resolve()
    expect(helper.last('releaseHeld').params).toEqual({ owner: 'sess-1' })
    expect(h.service.heldInputs('sess-1')).toEqual([])
  })

  it('supports click hold_ms and relative drag and scroll coordinates', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.click = () => ({ clicked: true })
    helper.responses.drag = () => ({ dragged: true })
    helper.responses.scroll = (params) => ({ scrolled: true, dx: params.dx ?? 0, dy: params.dy ?? 0 })
    const h = setup({ helper })
    await h.call('cua_observe', { window_id: 'w1' })
    await h.call('cua_screenshot', {})

    const held = await h.call('cua_click', { x: 10, y: 20, hold_ms: 300 })
    expect(held.isError).toBeFalsy()
    expect(helper.last('click').params).toEqual({
      windowId: 'w1',
      target: { captureId: 'c1', x: 10, y: 20 },
      owner: 'sess-1',
      holdMs: 300,
    })
    const clicks = helper.count('click')
    const over = await h.call('cua_click', { x: 10, y: 20, hold_ms: 5001 })
    expect(over.isError).toBe(true)
    expect(textOf(over)).toContain('INVALID_ARGUMENT')
    expect(helper.count('click')).toBe(clicks)

    const dragged = await h.call('cua_drag', {
      from_x: 0,
      from_y: 0,
      to_x: 999,
      to_y: 999,
      relative: true,
    })
    expect(dragged.isError).toBeFalsy()
    expect(helper.last('drag').params).toMatchObject({
      windowId: 'w1',
      owner: 'sess-1',
      from: { captureId: 'c1', x: 0, y: 0, relative: true },
      to: { captureId: 'c1', x: 999, y: 999, relative: true },
    })

    const scrolled = await h.call('cua_scroll', { dy: 2, at_x: 500, at_y: 500, relative: true })
    expect(scrolled.isError).toBeFalsy()
    expect(helper.last('scroll').params).toMatchObject({
      windowId: 'w1',
      owner: 'sess-1',
      at: { captureId: 'c1', x: 500, y: 500, relative: true },
    })
  })

  it('shows a window in the background without activating it', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.showWindow = (params) => ({
      shown: true,
      windowId: params.windowId,
      foregroundChanged: false,
    })
    const h = setup({ helper })
    const shown = await h.call('cua_show', { window_id: 'w2' })
    expect(shown.isError).toBeFalsy()
    expect(textOf(shown)).toBe('Showed window w2 without activating it.')
    expect(helper.last('showWindow').params).toEqual({ windowId: 'w2' })
    expect(h.service.status('sess-1').windowId).toBeNull()
  })

  it('observes show_diff with a baseline and formats added, updated, moved and removed nodes', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    let observes = 0
    helper.responses.observe = () => {
      observes += 1
      if (observes === 1) {
        return {
          snapshotId: 's1',
          windowId: 'w1',
          title: 'Editor',
          width: 800,
          height: 600,
          nodeCount: 2,
          matchedCount: 2,
          truncated: false,
          elements: [
            { elementId: 'e1', role: 'Window', name: 'Editor' },
            { elementId: 'e2', role: 'Button', name: 'Save', enabled: true },
          ],
        }
      }
      if (observes === 2) {
        return {
          snapshotId: 's2',
          windowId: 'w1',
          title: 'Editor',
          width: 800,
          height: 600,
          nodeCount: 3,
          matchedCount: 2,
          truncated: false,
          elements: [
            { elementId: 'e2', role: 'Button', name: 'Save as', enabled: true },
            { elementId: 'e4', role: 'Edit', name: 'New', parentId: 'e1' },
          ],
          diff: {
            baselineSnapshotId: 's1',
            full: false,
            added: ['e4'],
            updated: [{ elementId: 'e2', changes: { name: { from: 'Save', to: 'Save as' } } }],
            removed: ['e3'],
            moved: [{ elementId: 'e4', fromParentId: 'e2', toParentId: 'e1' }],
            unchangedCount: 1,
          },
        }
      }
      return {
        snapshotId: 's3',
        windowId: 'w1',
        title: 'Editor',
        width: 800,
        height: 600,
        nodeCount: 1,
        matchedCount: 1,
        truncated: false,
        elements: [{ elementId: 'e1', role: 'Window', name: 'Editor' }],
        diff: { full: true, reason: 'NO_BASELINE' },
      }
    }
    const h = setup({ helper })
    const first = await h.call('cua_observe', { window_id: 'w1' })
    expect(first.isError).toBeFalsy()
    expect(textOf(first)).toContain('snapshot s1 · window w1')
    expect(helper.last('observe').params.showDiff).toBeUndefined()

    const second = await h.call('cua_observe', { window_id: 'w1', show_diff: true })
    expect(second.isError).toBeFalsy()
    expect(helper.last('observe').params).toMatchObject({ showDiff: true, baselineSnapshotId: 's1' })
    const diffText = textOf(second)
    expect(diffText).toContain('snapshot s2 · window w1 "Editor" · 800x600 · 3 nodes · diff s1→s2 (+1 ~1 -1 >1, 1 unchanged)')
    expect(diffText).toContain('~e2 Button "Save as" changes: { name: "Save" → "Save as" }')
    expect(diffText).toContain('+e4 Edit "New" parent=e1')
    expect(diffText).toContain('>e4 parent e2 → e1')
    expect(diffText).toContain('-e3')

    const fallback = await h.call('cua_observe', { window_id: 'w1', show_diff: true })
    expect(textOf(fallback)).toContain('(diff unavailable: NO_BASELINE; full tree returned)')

    // Old helper without uiaExtras: show_diff silently returns the full tree.
    const old = new FakeHelper()
    old.info = helloInfo({ extras: false })
    const o = setup({ helper: old })
    const oldResult = await o.call('cua_observe', { window_id: 'w1', show_diff: true })
    expect(oldResult.isError).toBeFalsy()
    expect(textOf(oldResult)).toContain('(diff unavailable: this helper does not support show_diff; full tree returned)')
  })

  it('lists and performs named UIA actions and selects text', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.listActions = () => ({
      actions: [
        { name: 'Invoke.Invoke' },
        {
          name: 'Value.SetValue',
          schema: { type: 'object', properties: { value: { type: ['string', 'number'] } }, required: ['value'] },
        },
      ],
    })
    helper.responses.performAction = (params) => ({ performed: params.action })
    helper.responses.selectText = (params) => ({ selected: true, selectionType: params.selectionType })
    const h = setup({ helper })
    await h.call('cua_observe', { window_id: 'w1' })

    const listed = await h.call('cua_list_actions', { element_id: 'e2' })
    expect(listed.isError).toBeFalsy()
    expect(textOf(listed)).toContain('Actions for e2:\n- Invoke.Invoke\n- Value.SetValue {"type":"object"')
    expect(helper.last('listActions').params).toEqual({
      windowId: 'w1',
      snapshotId: 's1',
      elementId: 'e2',
    })

    const performed = await h.call('cua_perform_action', {
      element_id: 'e2',
      action: 'Value.SetValue',
      argument: { value: 'hello' },
    })
    expect(performed.isError).toBeFalsy()
    expect(textOf(performed)).toBe('Performed Value.SetValue on e2.')
    expect(helper.last('performAction').params).toEqual({
      windowId: 'w1',
      snapshotId: 's1',
      elementId: 'e2',
      action: 'Value.SetValue',
      argument: { value: 'hello' },
    })

    const selected = await h.call('cua_select_text', {
      element_id: 'e2',
      text: 'hello',
      prefix: '>',
      suffix: '<',
      selection_type: 'cursor_after',
    })
    expect(selected.isError).toBeFalsy()
    expect(textOf(selected)).toBe('Placed the cursor after "hello" in e2.')
    expect(helper.last('selectText').params).toEqual({
      windowId: 'w1',
      snapshotId: 's1',
      elementId: 'e2',
      text: 'hello',
      prefix: '>',
      suffix: '<',
      selectionType: 'cursor_after',
    })

    const approves = h.approve.mock.calls.length
    const selects = helper.count('selectText')
    const empty = await h.call('cua_select_text', { element_id: 'e2', text: '' })
    expect(empty.isError).toBe(true)
    expect(textOf(empty)).toContain('INVALID_ARGUMENT')
    expect(helper.count('selectText')).toBe(selects)
    expect(h.approve.mock.calls.length).toBe(approves)

    // Old helper without uiaExtras: named actions refuse before any call.
    const old = new FakeHelper()
    old.info = helloInfo({ extras: false })
    const o = setup({ helper: old })
    await o.call('cua_observe', { window_id: 'w1' })
    const unsupported = await o.call('cua_list_actions', { element_id: 'e2' })
    expect(unsupported.isError).toBe(true)
    expect(textOf(unsupported)).toContain('UNSUPPORTED')
    expect(old.count('listActions')).toBe(0)
  })
})
