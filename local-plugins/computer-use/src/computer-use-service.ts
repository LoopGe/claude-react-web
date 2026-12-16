import { existsSync } from 'node:fs'
import {
  CuaHelperClient,
  CuaHelperError,
  DEFAULT_MAX_IMAGE_SIDE,
  DEFAULT_MAX_SCREENSHOT_BYTES,
  type CuaHelperCallOptions,
  type CuaHelperClientOptions,
  type CuaHelperHelloResult,
} from './helper-client.js'
import type { ActivityEntry, PanelStatus } from './rpc-types.js'

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

export interface RawWindow {
  windowId: string
  title: string
  className?: string
  pid?: number
  processName?: string | null
  executablePath?: string | null
  bounds?: Bounds
  minimized?: boolean
  maximized?: boolean
  foreground?: boolean
  elevated?: boolean | null
  integrity?: string
}

export interface RawElement {
  elementId: string
  parentId?: string
  role: string
  name?: string
  value?: string
  automationId?: string
  className?: string
  enabled?: boolean
  focused?: boolean
  password?: boolean
  offscreen?: boolean
  patterns?: string[]
  bounds?: Bounds
}

export interface RawObserve {
  snapshotId: string
  windowId: string
  title?: string
  width?: number
  height?: number
  truncated?: boolean
  hasUnreadableElements?: boolean
  nodeCount?: number
  elements: RawElement[]
}

export interface WindowsResult {
  windows: RawWindow[]
  truncated?: boolean
}

export interface RawScreenshot {
  captureId: string
  windowId: string
  mimeType: string
  data: string
  pixelWidth: number
  pixelHeight: number
  windowWidth: number
  windowHeight: number
  scale: number
  bounds?: Bounds
  capturedAt: number
  preview?: { mimeType: string; data: string; width: number; height: number }
}

export interface HelperClient {
  readonly info: CuaHelperHelloResult | null
  readonly running: boolean
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CuaHelperCallOptions,
  ): Promise<T>
  dispose(): Promise<void>
}

export interface ObserveArgs {
  windowId: string
  maxNodes?: number
  maxDepth?: number
}

export interface ScreenshotArgs {
  windowId?: string
  maxSide?: number
}

export type MouseButton = 'left' | 'right' | 'middle'
export type ModifierName = 'ctrl' | 'shift' | 'alt' | 'win'

export interface ClickArgs {
  elementId?: string
  x?: number
  y?: number
  button?: MouseButton
  count?: number
  modifiers?: ModifierName[]
}

export interface DragArgs {
  fromElementId?: string
  fromX?: number
  fromY?: number
  toElementId?: string
  toX?: number
  toY?: number
  button?: MouseButton
  durationMs?: number
}

export interface ScrollArgs {
  dx?: number
  dy?: number
  atElementId?: string
  atX?: number
  atY?: number
}

export interface LaunchArgs {
  path: string
  args?: string[]
  cwd?: string
}

export interface ComputerUseServiceOptions {
  helperPath: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  createClient?: (options: CuaHelperClientOptions) => HelperClient
  maxImageSide?: number
  maxScreenshotBytes?: number
  log?: { debug(message: string): void }
}

interface SessionState {
  windowId: string | null
  windowTitle: string | null
  snapshotId: string | null
  captureId: string | null
  preview: PanelStatus['preview']
  activity: ActivityEntry[]
}

const MAX_SESSIONS = 100
const MAX_ACTIVITY = 50

function clampOption(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export class ComputerUseService {
  private readonly client: HelperClient | null
  private readonly problem: string | null
  private readonly sessions = new Map<string, SessionState>()
  private desktopAvailable: boolean | null = null
  private desktopAvailableForPid: number | null = null

  constructor(options: ComputerUseServiceOptions) {
    const platform = options.platform ?? process.platform
    const exists = options.exists ?? existsSync
    if (platform !== 'win32') {
      this.problem = 'Computer Use requires Windows 10 version 2004 or later.'
      this.client = null
      return
    }
    if (!exists(options.helperPath)) {
      this.problem = 'The Computer Use helper executable is missing.'
      this.client = null
      return
    }
    this.problem = null
    const clientOptions: CuaHelperClientOptions = {
      executablePath: options.helperPath,
      maxImageSide: clampOption(options.maxImageSide, 64, 8000, DEFAULT_MAX_IMAGE_SIDE),
      maxScreenshotBytes: clampOption(options.maxScreenshotBytes, 64 * 1024, 5 * 1024 * 1024, DEFAULT_MAX_SCREENSHOT_BYTES),
    }
    if (options.log?.debug) {
      const debug = options.log.debug.bind(options.log)
      clientOptions.onDiagnostic = (line: string) => debug(`cua helper: ${line}`)
    }
    const createClient = options.createClient ?? ((config) => new CuaHelperClient(config))
    this.client = createClient(clientOptions)
  }

  async dispose(): Promise<void> {
    const client = this.client
    this.sessions.clear()
    if (client) await client.dispose().catch(() => undefined)
  }

  async listWindows(signal: AbortSignal): Promise<WindowsResult> {
    return this.requireClient().call<WindowsResult>('listWindows', {}, { signal, retryOnExit: true })
  }

  async observe(sessionId: string, signal: AbortSignal, args: ObserveArgs): Promise<RawObserve> {
    const params: Record<string, unknown> = { windowId: args.windowId }
    if (args.maxNodes !== undefined) params.maxNodes = args.maxNodes
    if (args.maxDepth !== undefined) params.maxDepth = args.maxDepth
    const result = await this.requireClient().call<RawObserve>('observe', params, {
      signal,
      retryOnExit: true,
    })
    const state = this.state(sessionId)
    this.applyTarget(state, result.windowId, result.title)
    state.snapshotId = result.snapshotId
    return result
  }

  async screenshot(sessionId: string, signal: AbortSignal, args: ScreenshotArgs): Promise<RawScreenshot> {
    const state = this.state(sessionId)
    const windowId = args.windowId ?? this.requireActiveWindow(state)
    const params: Record<string, unknown> = { windowId, preview: true }
    if (args.maxSide !== undefined) params.maxSide = args.maxSide
    const result = await this.requireClient().call<RawScreenshot>('screenshot', params, {
      signal,
      retryOnExit: true,
    })
    if (state.windowId !== result.windowId) this.applyTarget(state, result.windowId, undefined)
    state.captureId = result.captureId
    state.preview = result.preview
      ? {
          mimeType: result.preview.mimeType,
          data: result.preview.data,
          width: result.preview.width,
          height: result.preview.height,
          capturedAt: result.capturedAt,
        }
      : null
    return result
  }

  async activate(sessionId: string, signal: AbortSignal, windowId?: string): Promise<Record<string, unknown>> {
    const state = this.state(sessionId)
    const target = windowId ?? this.requireActiveWindow(state)
    const result = await this.requireClient().call<Record<string, unknown>>(
      'activateWindow',
      { windowId: target },
      { signal },
    )
    if (state.windowId !== target) this.applyTarget(state, target, undefined)
    return result
  }

  async launch(signal: AbortSignal, args: LaunchArgs): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { path: args.path }
    if (args.args && args.args.length > 0) params.args = args.args
    if (args.cwd !== undefined) params.cwd = args.cwd
    return this.requireClient().call<Record<string, unknown>>('launchApp', params, { signal })
  }

  async click(sessionId: string, signal: AbortSignal, args: ClickArgs): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    const target = this.targetFrom(state, args.elementId, args.x, args.y)
    if (!target) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide element_id or x and y for the click point.')
    const params: Record<string, unknown> = { windowId, target }
    if (args.button !== undefined) params.button = args.button
    if (args.count !== undefined) params.count = args.count
    if (args.modifiers && args.modifiers.length > 0) params.modifiers = args.modifiers
    return client.call<Record<string, unknown>>('click', params, { signal })
  }

  async drag(sessionId: string, signal: AbortSignal, args: DragArgs): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    const from = this.targetFrom(state, args.fromElementId, args.fromX, args.fromY)
    const to = this.targetFrom(state, args.toElementId, args.toX, args.toY)
    if (!from || !to) {
      throw new CuaHelperError(
        'INVALID_ARGUMENT',
        'Provide from_element_id or from_x/from_y, and to_element_id or to_x/to_y.',
      )
    }
    const params: Record<string, unknown> = { windowId, from, to }
    if (args.button !== undefined) params.button = args.button
    if (args.durationMs !== undefined) params.durationMs = args.durationMs
    return client.call<Record<string, unknown>>('drag', params, { signal })
  }

  async scroll(sessionId: string, signal: AbortSignal, args: ScrollArgs): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    const hasAt = args.atElementId !== undefined || args.atX !== undefined || args.atY !== undefined
    let at: Record<string, unknown> | undefined
    if (hasAt) {
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY)
      if (!at) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide at_element_id or at_x and at_y for the scroll point.')
    }
    const params: Record<string, unknown> = { windowId }
    if (args.dx !== undefined) params.dx = args.dx
    if (args.dy !== undefined) params.dy = args.dy
    if (at) params.at = at
    return client.call<Record<string, unknown>>('scroll', params, { signal })
  }

  async typeText(sessionId: string, signal: AbortSignal, text: string): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    return client.call<Record<string, unknown>>('typeText', { windowId, text }, { signal })
  }

  async pressKey(sessionId: string, signal: AbortSignal, chord: string): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    return client.call<Record<string, unknown>>('pressKey', { windowId, chord }, { signal })
  }

  async invoke(sessionId: string, signal: AbortSignal, elementId: string): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    const snapshotId = this.requireSnapshot(state)
    return client.call<Record<string, unknown>>(
      'invokeElement',
      { windowId, snapshotId, elementId },
      { signal },
    )
  }

  async setValue(
    sessionId: string,
    signal: AbortSignal,
    elementId: string,
    value: string | number,
  ): Promise<Record<string, unknown>> {
    const client = this.requireClient()
    const state = this.state(sessionId)
    const windowId = this.requireActiveWindow(state)
    const snapshotId = this.requireSnapshot(state)
    return client.call<Record<string, unknown>>(
      'setValue',
      { windowId, snapshotId, elementId, value },
      { signal },
    )
  }

  recordActivity(sessionId: string, entry: ActivityEntry): void {
    const state = this.state(sessionId)
    state.activity.push(entry)
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
  }

  noteDesktopAvailability(available: boolean): void {
    this.desktopAvailable = available
    this.desktopAvailableForPid = this.client?.info?.pid ?? null
  }

  status(sessionId: string): PanelStatus {
    const state = this.state(sessionId)
    const info = this.client?.info ?? null
    const interactiveDesktop = info
      ? this.desktopAvailable !== null && this.desktopAvailableForPid === info.pid
        ? this.desktopAvailable
        : info.capabilities.interactiveDesktop
      : false
    return {
      supported: this.problem === null,
      problem: this.problem,
      running: this.client?.running ?? false,
      helper: info
        ? {
            version: info.helperVersion,
            capture: info.capabilities.capture,
            input: info.capabilities.input,
            interactiveDesktop,
            maxImageSide: info.limits.maxImageSide,
          }
        : null,
      windowId: state.windowId,
      windowTitle: state.windowTitle,
      snapshotId: state.snapshotId,
      captureId: state.captureId,
      preview: state.preview,
      activity: state.activity.slice(-30),
    }
  }

  private requireClient(): HelperClient {
    if (!this.client) {
      throw new CuaHelperError('UNSUPPORTED', this.problem ?? 'Computer Use is unavailable on this host.')
    }
    return this.client
  }

  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value
        if (oldest !== undefined) this.sessions.delete(oldest)
      }
      state = {
        windowId: null,
        windowTitle: null,
        snapshotId: null,
        captureId: null,
        preview: null,
        activity: [],
      }
      this.sessions.set(sessionId, state)
      return state
    }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, state)
    return state
  }

  private applyTarget(state: SessionState, windowId: string, title: string | undefined): void {
    if (state.windowId !== windowId) {
      state.windowId = windowId
      state.windowTitle = title ?? null
      state.snapshotId = null
      state.captureId = null
      state.preview = null
    } else if (title !== undefined) {
      state.windowTitle = title
    }
  }

  private requireActiveWindow(state: SessionState): string {
    if (!state.windowId) {
      throw new CuaHelperError(
        'NO_ACTIVE_WINDOW',
        'No active window. Call cua_list_windows, then cua_observe or cua_screenshot on a window first.',
      )
    }
    return state.windowId
  }

  private requireSnapshot(state: SessionState): string {
    if (!state.snapshotId) {
      throw new CuaHelperError(
        'OBSERVATION_REQUIRED',
        'Call cua_observe for the active window before using element_id.',
      )
    }
    return state.snapshotId
  }

  private targetFrom(
    state: SessionState,
    elementId: string | undefined,
    x: number | undefined,
    y: number | undefined,
  ): Record<string, unknown> | undefined {
    const hasElement = typeof elementId === 'string' && elementId.length > 0
    const hasX = typeof x === 'number'
    const hasY = typeof y === 'number'
    if (hasElement && (hasX || hasY)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'Use either element_id or x/y, not both.')
    }
    if (hasElement) {
      return { snapshotId: this.requireSnapshot(state), elementId }
    }
    if (hasX || hasY) {
      if (!hasX || !hasY) throw new CuaHelperError('INVALID_ARGUMENT', 'Both x and y are required for a point target.')
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'x and y must be finite numbers.')
      }
      if (!state.captureId) {
        throw new CuaHelperError(
          'OBSERVATION_REQUIRED',
          'Call cua_screenshot for the active window before using x/y.',
        )
      }
      return { captureId: state.captureId, x, y }
    }
    return undefined
  }
}