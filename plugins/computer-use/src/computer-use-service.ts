import { existsSync, statSync } from 'node:fs'
import {
  CuaHelperClient,
  CuaHelperError,
  DEFAULT_MAX_IMAGE_SIDE,
  DEFAULT_MAX_SCREENSHOT_BYTES,
  type CuaHelperCallOptions,
  type CuaHelperClientOptions,
  type CuaHelperHelloResult,
} from './helper-client.js'
import {
  appIdentityFromPath,
  appIdentityFromProcess,
  type AppIdentity,
} from './app-identity.js'
import {
  AppPermissionService,
  type AccessLease,
  type AccessPurpose,
  type CuaCall,
  type PermissionStorage,
} from './app-permissions.js'
import type {
  ActivityEntry,
  PanelStatus,
  PermissionStateView,
  SessionAppView,
} from './rpc-types.js'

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
  aumid?: string | null
  packageFamilyName?: string | null
  ownerWindowId?: string | null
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
  isDirectory?: (path: string) => boolean
  createClient?: (options: CuaHelperClientOptions) => HelperClient
  maxImageSide?: number
  maxScreenshotBytes?: number
  storage?: PermissionStorage
  now?: () => number
  log?: { debug(message: string): void; warn?(message: string): void }
}

interface SessionState {
  windowId: string | null
  windowTitle: string | null
  app: AppIdentity | null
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

function isAccessLost(error: unknown): boolean {
  return error instanceof CuaHelperError
    && (error.code === 'APP_ACCESS_REVOKED' || error.code === 'APP_ACCESS_DENIED')
}

function isFullyQualifiedWindowsPath(path: string): boolean {
  if (path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path)) return true
  return path.length >= 2 && (path[0] === '\\' || path[0] === '/') && (path[1] === '\\' || path[1] === '/')
}

function requireInteger(value: number, field: string): number {
  if (!Number.isInteger(value)) throw new CuaHelperError('INVALID_ARGUMENT', `${field} must be an integer`)
  if (value < -2147483648 || value > 2147483647) {
    throw new CuaHelperError('INVALID_ARGUMENT', `${field} is out of range`)
  }
  return value
}

const MOUSE_BUTTONS: ReadonlySet<string> = new Set(['left', 'right', 'middle'])
const CHORD_MODIFIERS: ReadonlySet<string> = new Set(['ctrl', 'control', 'shift', 'alt', 'win', 'windows', 'meta'])
const CHORD_NAMED_KEYS: ReadonlySet<string> = new Set([
  'enter', 'return', 'tab', 'escape', 'esc', 'space', 'backspace', 'back', 'delete', 'del',
  'insert', 'ins', 'home', 'end', 'pageup', 'prior', 'pagedown', 'next', 'left', 'arrowleft',
  'up', 'arrowup', 'right', 'arrowright', 'down', 'arrowdown', 'capslock', 'numlock',
  'scrolllock', 'scroll', 'printscreen', 'pause', 'apps', 'menu', 'plus', 'equal', 'comma',
  'minus', 'period', 'slash', 'backtick', 'grave', 'bracketleft', 'openbracket', 'backslash',
  'bracketright', 'closebracket', 'quote', 'semicolon',
])

function validateMouseButton(button: MouseButton | undefined): void {
  if (button !== undefined && !MOUSE_BUTTONS.has(button)) {
    throw new CuaHelperError('INVALID_ARGUMENT', 'button must be left, right or middle')
  }
}

function validateModifiers(modifiers: ModifierName[] | undefined): void {
  if (!modifiers) return
  for (const modifier of modifiers) {
    if (!CHORD_MODIFIERS.has(modifier)) {
      throw new CuaHelperError('INVALID_ARGUMENT', `Unknown modifier: ${String(modifier)}`)
    }
  }
}

function validateKeyChord(chord: string): void {
  if (typeof chord !== 'string' || chord.trim().length === 0) {
    throw new CuaHelperError('INVALID_ARGUMENT', 'chord is required')
  }
  const tokens = chord
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter((token) => token.length > 0)
  let keyCount = 0
  for (const token of tokens) {
    if (CHORD_MODIFIERS.has(token)) continue
    if (keyCount > 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'A key chord may contain only one non-modifier key')
    }
    if (!isKnownChordKey(token)) {
      throw new CuaHelperError('UNSUPPORTED', `Unknown key name: ${token}; use typeText for arbitrary text`)
    }
    keyCount += 1
  }
  if (keyCount === 0) {
    throw new CuaHelperError('INVALID_ARGUMENT', 'A key chord needs a non-modifier key')
  }
}

function isKnownChordKey(token: string): boolean {
  if (CHORD_NAMED_KEYS.has(token)) return true
  if (token.length === 1) return true
  return /^f([1-9]|1\d|2[0-4])$/.test(token)
}

export class ComputerUseService {
  private readonly client: HelperClient | null
  private readonly problem: string | null
  private readonly exists: (path: string) => boolean
  private readonly isDirectory: (path: string) => boolean
  private readonly permissions: AppPermissionService
  private readonly sessions = new Map<string, SessionState>()
  private readonly windowApps = new Map<string, AppIdentity | null>()
  private readonly iconCache = new Map<string, string | null>()
  private windowCachePid: number | null = null
  private desktopAvailable: boolean | null = null
  private desktopAvailableForPid: number | null = null

  constructor(options: ComputerUseServiceOptions) {
    const platform = options.platform ?? process.platform
    const exists = options.exists ?? existsSync
    this.exists = exists
    this.isDirectory = options.isDirectory ?? ((path: string) => {
      try {
        return statSync(path).isDirectory()
      } catch {
        return false
      }
    })
    this.permissions = new AppPermissionService({
      storage: options.storage,
      now: options.now,
      log: options.log,
    })
    this.permissions.onRevoked((event) => {
      for (const [sessionId, state] of this.sessions) {
        if (state.app?.id !== event.appId) continue
        if (event.sessionId !== undefined && event.sessionId !== sessionId) continue
        this.resetTarget(state)
      }
    })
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
    this.windowApps.clear()
    this.iconCache.clear()
    if (client) await client.dispose().catch(() => undefined)
  }

  async listWindows(signal: AbortSignal): Promise<WindowsResult> {
    const result = await this.requireClient().call<WindowsResult>('listWindows', {}, { signal, retryOnExit: true })
    this.rememberWindows(result.windows)
    return result
  }

  async observe(call: CuaCall, args: ObserveArgs): Promise<RawObserve> {
    this.requireClient()
    if (args.maxNodes !== undefined) requireInteger(args.maxNodes, 'maxNodes')
    if (args.maxDepth !== undefined) requireInteger(args.maxDepth, 'maxDepth')
    const state = this.state(call.sessionId)
    const app = await this.resolveWindowIdentity(args.windowId, call.signal)
    const lease = await this.authorizeWindowApp(call, args.windowId, app, 'operate', state)
    const params: Record<string, unknown> = { windowId: args.windowId }
    if (args.maxNodes !== undefined) params.maxNodes = args.maxNodes
    if (args.maxDepth !== undefined) params.maxDepth = args.maxDepth
    const result = await this.dispatchForState<RawObserve>(state, lease, call.signal, 'observe', params, { retryOnExit: true })
    this.applyTarget(state, result.windowId, result.title, lease.app)
    state.snapshotId = result.snapshotId
    return result
  }

  async screenshot(call: CuaCall, args: ScreenshotArgs): Promise<RawScreenshot> {
    this.requireClient()
    if (args.maxSide !== undefined) requireInteger(args.maxSide, 'maxSide')
    const state = this.state(call.sessionId)
    const windowId = args.windowId ?? this.requireActiveWindow(state)
    const app = state.windowId === windowId && state.app
      ? state.app
      : await this.resolveWindowIdentity(windowId, call.signal)
    const lease = await this.authorizeWindowApp(call, windowId, app, 'operate', state)
    const params: Record<string, unknown> = { windowId, preview: true }
    if (args.maxSide !== undefined) params.maxSide = args.maxSide
    const result = await this.dispatchForState<RawScreenshot>(state, lease, call.signal, 'screenshot', params, { retryOnExit: true })
    if (state.windowId !== result.windowId) this.applyTarget(state, result.windowId, undefined, lease.app)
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

  async activate(call: CuaCall, windowId?: string): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const target = windowId ?? this.requireActiveWindow(state)
    const app = state.windowId === target && state.app
      ? state.app
      : await this.resolveWindowIdentity(target, call.signal)
    const lease = await this.authorizeWindowApp(call, target, app, 'operate', state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      lease,
      call.signal,
      'activateWindow',
      { windowId: target },
    )
    if (state.windowId !== target) this.applyTarget(state, target, undefined, lease.app)
    return result
  }

  async launch(call: CuaCall, args: LaunchArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    this.validateLaunchPath(args.path)
    if (args.args !== undefined) {
      if (!Array.isArray(args.args) || args.args.some((arg) => typeof arg !== 'string')) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'args must be an array of strings')
      }
      if (args.args.length > 64) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'too many launch arguments')
      }
    }
    if (args.cwd !== undefined) {
      if (!isFullyQualifiedWindowsPath(args.cwd)) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'cwd must be a fully qualified path')
      }
      if (!this.isDirectory(args.cwd)) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'cwd does not exist')
      }
    }
    const app = appIdentityFromPath(args.path)
    const lease = await this.authorizeApp(call, app, 'launch')
    const params: Record<string, unknown> = { path: args.path }
    if (args.args && args.args.length > 0) params.args = args.args
    if (args.cwd !== undefined) params.cwd = args.cwd
    return this.callHelper<Record<string, unknown>>(lease, call.signal, 'launchApp', params)
  }

  async click(call: CuaCall, args: ClickArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const target = this.targetFrom(state, args.elementId, args.x, args.y)
    if (!target) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide element_id or x and y for the click point.')
    validateMouseButton(args.button)
    validateModifiers(args.modifiers)
    if (args.count !== undefined) {
      requireInteger(args.count, 'count')
      if (args.count < 1 || args.count > 3) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'count must be between 1 and 3')
      }
    }
    const params: Record<string, unknown> = { windowId, target }
    if (args.button !== undefined) params.button = args.button
    if (args.count !== undefined) params.count = args.count
    if (args.modifiers && args.modifiers.length > 0) params.modifiers = args.modifiers
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(state, lease, call.signal, 'click', params)
  }

  async drag(call: CuaCall, args: DragArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const from = this.targetFrom(state, args.fromElementId, args.fromX, args.fromY)
    const to = this.targetFrom(state, args.toElementId, args.toX, args.toY)
    if (!from || !to) {
      throw new CuaHelperError(
        'INVALID_ARGUMENT',
        'Provide from_element_id or from_x/from_y, and to_element_id or to_x/to_y.',
      )
    }
    validateMouseButton(args.button)
    if (args.durationMs !== undefined) requireInteger(args.durationMs, 'durationMs')
    const params: Record<string, unknown> = { windowId, from, to }
    if (args.button !== undefined) params.button = args.button
    if (args.durationMs !== undefined) params.durationMs = args.durationMs
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(state, lease, call.signal, 'drag', params)
  }

  async scroll(call: CuaCall, args: ScrollArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const hasAt = args.atElementId !== undefined || args.atX !== undefined || args.atY !== undefined
    let at: Record<string, unknown> | undefined
    if (hasAt) {
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY)
      if (!at) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide at_element_id or at_x and at_y for the scroll point.')
    }
    if (args.dx !== undefined) requireInteger(args.dx, 'dx')
    if (args.dy !== undefined) requireInteger(args.dy, 'dy')
    const dx = args.dx ?? 0
    const dy = args.dy ?? 0
    if (dx < -50 || dx > 50 || dy < -50 || dy > 50) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'dx and dy are limited to 50 notches per call')
    }
    if (dx === 0 && dy === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'dx or dy must be non-zero')
    }
    const params: Record<string, unknown> = { windowId }
    if (args.dx !== undefined) params.dx = args.dx
    if (args.dy !== undefined) params.dy = args.dy
    if (at) params.at = at
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(state, lease, call.signal, 'scroll', params)
  }

  async typeText(call: CuaCall, text: string): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof text !== 'string' || text.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'text must not be empty')
    }
    if (text.length > 8000) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'text exceeds 8000 characters; split it into smaller calls')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(state, lease, call.signal, 'typeText', { windowId, text })
  }

  async pressKey(call: CuaCall, chord: string): Promise<Record<string, unknown>> {
    this.requireClient()
    validateKeyChord(chord)
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(state, lease, call.signal, 'pressKey', { windowId, chord })
  }

  async invoke(call: CuaCall, elementId: string): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof elementId !== 'string' || elementId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'elementId is required')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const snapshotId = this.requireSnapshot(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      lease,
      call.signal,
      'invokeElement',
      { windowId, snapshotId, elementId },
    )
  }

  async setValue(
    call: CuaCall,
    elementId: string,
    value: string | number,
  ): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof elementId !== 'string' || elementId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'elementId is required')
    }
    if (typeof value === 'string') {
      if (value.length > 10000) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'value exceeds 10000 characters')
      }
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new CuaHelperError('INVALID_ARGUMENT', 'value must be a finite number')
    } else {
      throw new CuaHelperError('INVALID_ARGUMENT', 'value must be a string or number')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const snapshotId = this.requireSnapshot(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      lease,
      call.signal,
      'setValue',
      { windowId, snapshotId, elementId, value },
    )
  }

  permissionState(): Promise<PermissionStateView> {
    return this.permissions.state()
  }

  sessionApps(sessionId: string): Promise<SessionAppView[]> {
    return this.permissions.sessionState(sessionId)
  }

  revokeAlways(appId: string): Promise<boolean> {
    return this.permissions.revokeAlways(appId)
  }

  clearDenial(appId: string): Promise<boolean> {
    return this.permissions.clearDenial(appId)
  }

  revokeSession(sessionId: string, appId: string): Promise<boolean> {
    return this.permissions.revokeSession(sessionId, appId)
  }

  activeAppName(sessionId: string): string | null {
    return this.state(sessionId).app?.name ?? null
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
      appId: state.app?.id ?? null,
      appName: state.app?.name ?? null,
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
    this.syncWindowCachePid()
    let state = this.sessions.get(sessionId)
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value
        if (oldest !== undefined) this.sessions.delete(oldest)
      }
      state = {
        windowId: null,
        windowTitle: null,
        app: null,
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

  private applyTarget(
    state: SessionState,
    windowId: string,
    title: string | undefined,
    app?: AppIdentity,
  ): void {
    if (state.windowId !== windowId) {
      state.windowId = windowId
      state.windowTitle = title ?? null
      state.app = app ?? null
      state.snapshotId = null
      state.captureId = null
      state.preview = null
    } else {
      if (title !== undefined) state.windowTitle = title
      if (app) state.app = app
    }
  }

  private resetTarget(state: SessionState): void {
    state.windowId = null
    state.windowTitle = null
    state.app = null
    state.snapshotId = null
    state.captureId = null
    state.preview = null
  }

  private rememberWindows(windows: RawWindow[]): void {
    this.syncWindowCachePid()
    const direct = new Map<string, AppIdentity | null>()
    const byId = new Map<string, RawWindow>()
    for (const window of windows) {
      byId.set(window.windowId, window)
      direct.set(window.windowId, appIdentityFromProcess(window))
    }
    const resolved = new Map<string, AppIdentity | null>()
    const MAX_OWNER_DEPTH = 8
    const resolve = (windowId: string, seen: Set<string>, depth: number): AppIdentity | null => {
      if (resolved.has(windowId)) return resolved.get(windowId) ?? null
      if (seen.has(windowId) || depth > MAX_OWNER_DEPTH) return null
      seen.add(windowId)
      let identity = direct.get(windowId) ?? null
      if (!identity || identity.weak) {
        // Owned dialogs/popups share the owning application's consent when
        // their own metadata cannot identify an application (missing, or a
        // weak process-name-only fallback such as a frame host without an AUMID).
        const ownerId = byId.get(windowId)?.ownerWindowId
        if (typeof ownerId === 'string' && ownerId.length > 0) {
          const ownerIdentity = resolve(ownerId, seen, depth + 1)
          if (ownerIdentity) identity = ownerIdentity
        }
      }
      resolved.set(windowId, identity)
      return identity
    }
    for (const window of windows) {
      this.windowApps.set(window.windowId, resolve(window.windowId, new Set(), 0))
    }
  }

  private syncWindowCachePid(): void {
    const pid = this.client?.info?.pid ?? null
    if (pid !== this.windowCachePid) {
      this.windowApps.clear()
      this.windowCachePid = pid
      for (const state of this.sessions.values()) this.resetTarget(state)
    }
  }

  private async resolveWindowIdentity(windowId: string, signal: AbortSignal): Promise<AppIdentity> {
    const identityUnavailable = (): CuaHelperError =>
      new CuaHelperError('APP_IDENTITY_UNAVAILABLE', 'The window has no readable application identity; it cannot be authorized.')
    this.syncWindowCachePid()
    const cached = this.windowApps.get(windowId)
    if (cached === null) throw identityUnavailable()
    if (cached !== undefined) return cached
    await this.listWindows(signal)
    const refreshed = this.windowApps.get(windowId)
    if (refreshed === null) throw identityUnavailable()
    if (refreshed !== undefined) return refreshed
    throw new CuaHelperError('WINDOW_NOT_FOUND', 'The window is not known to this helper; list windows again.')
  }

  private async withIcon(app: AppIdentity, signal: AbortSignal): Promise<AppIdentity> {
    if (!app.executablePath || app.icon !== undefined) return app
    let icon = this.iconCache.get(app.executablePath)
    if (icon === undefined) {
      try {
        const result = await this.requireClient().call<{ icon?: unknown }>(
          'appIcon',
          { path: app.executablePath },
          { signal },
        )
        icon = typeof result.icon === 'string' && result.icon.startsWith('data:image/') ? result.icon : null
      } catch (error) {
        if (signal.aborted) throw error
        icon = null
      }
      this.iconCache.set(app.executablePath, icon)
    }
    return icon ? { ...app, icon } : app
  }

  private async authorizeApp(call: CuaCall, app: AppIdentity, purpose: AccessPurpose): Promise<AccessLease> {
    const subject = await this.withIcon(app, call.signal)
    return this.permissions.ensureAccess(call, subject, purpose)
  }

  private async authorizeWindowApp(
    call: CuaCall,
    windowId: string,
    app: AppIdentity,
    purpose: AccessPurpose,
    state: SessionState,
  ): Promise<AccessLease> {
    try {
      return await this.authorizeApp(call, app, purpose)
    } catch (error) {
      if (state.windowId === windowId && isAccessLost(error)) this.resetTarget(state)
      throw error
    }
  }

  private async authorizeActive(
    call: CuaCall,
    app: AppIdentity,
    state: SessionState,
  ): Promise<AccessLease> {
    try {
      return await this.authorizeApp(call, app, 'operate')
    } catch (error) {
      if (isAccessLost(error)) this.resetTarget(state)
      throw error
    }
  }

  private callHelper<T>(
    lease: AccessLease,
    signal: AbortSignal,
    method: string,
    params: Record<string, unknown>,
    options: { retryOnExit?: boolean } = {},
  ): Promise<T> {
    const client = this.requireClient()
    return this.permissions.runLease(lease, signal, (leaseSignal) =>
      client.call<T>(method, params, {
        signal: leaseSignal,
        ...(options.retryOnExit ? { retryOnExit: true } : {}),
      }),
    )
  }

  /** A window operation whose lease lost access resets the cached target so
   *  stale snapshots/captures cannot be reused after a revocation. */
  private async dispatchForState<T>(
    state: SessionState,
    lease: AccessLease,
    signal: AbortSignal,
    method: string,
    params: Record<string, unknown>,
    options: { retryOnExit?: boolean } = {},
  ): Promise<T> {
    try {
      return await this.callHelper<T>(lease, signal, method, params, options)
    } catch (error) {
      if (isAccessLost(error) && state.app?.id === lease.appId) {
        this.resetTarget(state)
      }
      throw error
    }
  }

  private validateLaunchPath(path: string): void {
    if (typeof path !== 'string' || !isFullyQualifiedWindowsPath(path)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'path must be a fully qualified executable path')
    }
    if (!path.toLowerCase().endsWith('.exe')) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'only absolute .exe paths are supported')
    }
    if (!this.exists(path)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'path does not exist')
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

  private requireActiveTarget(state: SessionState): { windowId: string; app: AppIdentity } {
    if (!state.windowId || !state.app) {
      throw new CuaHelperError(
        'NO_ACTIVE_WINDOW',
        'No active window. Call cua_list_windows, then cua_observe or cua_screenshot on a window first.',
      )
    }
    return { windowId: state.windowId, app: state.app }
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