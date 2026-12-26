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
  Bounds,
  CapabilityDiagnostic,
  ImeState,
  MonitorInfo,
  PanelDisplayState,
  PanelPreview,
  PanelStatus,
  PanelStreamState,
  PermissionStateView,
  SessionAppView,
  WatchRuleView,
  WindowDisplayState,
} from './rpc-types.js'
import {
  ELEMENT_FIELDS,
  WINDOW_FIELDS,
  applySelector,
  normalizeProjection,
  normalizeSelector,
  type Selector,
} from './query.js'

export type { Bounds, MonitorInfo }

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
  /** Top-level owner (root of the owner chain); additive helper field. */
  rootOwnerWindowId?: string | null
  /** True for a visible owned modal dialog; additive helper field. */
  modal?: boolean
  /** Window DPI; additive helper field. */
  dpi?: number
  /** Monitor the window is on; additive helper field. */
  monitor?: MonitorInfo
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
  matchedCount?: number
  /** Window DPI at observation time; additive helper field. */
  dpi?: number
  /** Monitor the window was on at observation time; additive helper field. */
  monitor?: MonitorInfo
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
  /** Window DPI at capture time; additive helper field. */
  dpi?: number
  /** Monitor the window was on at capture time; additive helper field. */
  monitor?: MonitorInfo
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
  query?: unknown
  fields?: unknown
  detail?: unknown
}

export interface ScreenshotArgs {
  windowId?: string
  maxSide?: number
  /** Background preview rules must not switch the session's active target. */
  background?: boolean
}

export type MouseButton = 'left' | 'right' | 'middle'
export type ModifierName = 'ctrl' | 'shift' | 'alt' | 'win'

export interface ClickArgs {
  elementId?: string
  x?: number
  y?: number
  captureId?: string
  button?: MouseButton
  count?: number
  modifiers?: ModifierName[]
}

export interface DragArgs {
  fromElementId?: string
  fromX?: number
  fromY?: number
  fromCaptureId?: string
  toElementId?: string
  toX?: number
  toY?: number
  toCaptureId?: string
  button?: MouseButton
  durationMs?: number
}

export interface ScrollArgs {
  dx?: number
  dy?: number
  atElementId?: string
  atX?: number
  atY?: number
  atCaptureId?: string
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
  publishPanelState?: (sessionId: string, state: PanelStreamState) => void
}

interface CaptureRecord {
  id: string
  windowId: string
  mimeType: string
  pixelWidth: number
  pixelHeight: number
  windowWidth: number
  windowHeight: number
  scale: number
  bounds?: Bounds
  preview?: { mimeType: string; data: string; width: number; height: number }
  createdAt: number
  expiresAt: number
}

interface WatchRuleInternal {
  id: string
  selector: Selector
  intervalMs: number
  createdAt: number
  expiresAt: number
  state: 'active' | 'stopped' | 'expired'
  reason?: string
  lastCaptureAt?: number
  lastError?: string
  timer?: ReturnType<typeof setInterval>
  expiryTimer?: ReturnType<typeof setTimeout>
  running?: boolean
}

/** Observation-derived state that display changes invalidate while keeping the target. */
export interface ObservationState {
  windowId: string | null
  windowTitle: string | null
  app: AppIdentity | null
  snapshotId: string | null
  captureId: string | null
  preview: PanelStatus['preview']
  panelPreview: { captureId: string; preview: PanelPreview } | null
  captures: { clear(): void }
  windowDisplay: WindowDisplayState | null
}

/**
 * Drop observation-derived state after a DISPLAY_CHANGED failure while keeping
 * the active window target (windowId/windowTitle/app/ime) so the caller only
 * needs to re-observe.
 */
export function invalidateObservation(state: ObservationState): void {
  state.snapshotId = null
  state.captureId = null
  state.preview = null
  state.panelPreview = null
  state.captures.clear()
  state.windowDisplay = null
}

interface SessionState extends ObservationState {
  activity: ActivityEntry[]
  captures: Map<string, CaptureRecord>
  rules: Map<string, WatchRuleInternal>
  /** Latest text-input/IME state from typeText. */
  ime: ImeState | null
}

const MAX_SESSIONS = 100
const MAX_ACTIVITY = 50
const MAX_CAPTURES = 5
const CAPTURE_TTL_MS = 10 * 60_000
const MAX_RULES = 3
const MAX_RULE_RECORDS = 12
const PANEL_STATE_DEBOUNCE_MS = 150
const RULE_MIN_INTERVAL_MS = 250
const RULE_MAX_INTERVAL_MS = 60_000
const RULE_MAX_TTL_MS = 60 * 60_000

function queryError(error: unknown): CuaHelperError {
  if (error instanceof CuaHelperError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new CuaHelperError('INVALID_ARGUMENT', message)
}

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
  private readonly now: () => number
  private readonly publishPanelState?: (sessionId: string, state: PanelStreamState) => void
  private readonly panelTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly panelDirty = new Set<string>()
  private readonly lastErrors = new Map<CapabilityDiagnostic['id'], { code: string; message: string; at: number }>()
  private ruleSeq = 0

  constructor(options: ComputerUseServiceOptions) {
    const platform = options.platform ?? process.platform
    const exists = options.exists ?? existsSync
    this.now = options.now ?? (() => Date.now())
    this.publishPanelState = options.publishPanelState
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
        this.stopAllRules(state, 'revoked')
        this.resetTarget(state)
        this.schedulePanelState(sessionId)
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
    for (const timer of this.panelTimers.values()) clearTimeout(timer)
    this.panelTimers.clear()
    this.panelDirty.clear()
    for (const state of this.sessions.values()) this.stopAllRules(state, 'disposed', true)
    this.sessions.clear()
    this.windowApps.clear()
    this.iconCache.clear()
    if (client) await client.dispose().catch(() => undefined)
  }

  async listWindows(signal: AbortSignal, query?: unknown): Promise<WindowsResult> {
    let selector: Selector | undefined
    if (query !== undefined) {
      try {
        selector = normalizeSelector(query, WINDOW_FIELDS)
      } catch (error) {
        throw queryError(error)
      }
    }
    const result = await this.requireClient().call<WindowsResult>('listWindows', {}, { signal, retryOnExit: true })
    this.rememberWindows(result.windows)
    if (!selector) return result
    const windows = applySelector(result.windows as unknown as Array<Record<string, unknown>>, selector) as unknown as RawWindow[]
    return { ...result, windows }
  }

  async observe(call: CuaCall, args: ObserveArgs): Promise<RawObserve> {
    this.requireClient()
    if (args.maxNodes !== undefined) requireInteger(args.maxNodes, 'maxNodes')
    if (args.maxDepth !== undefined) requireInteger(args.maxDepth, 'maxDepth')
    let selector: Selector | undefined
    try {
      if (args.query !== undefined) selector = normalizeSelector(args.query, ELEMENT_FIELDS)
      const projection = normalizeProjection({ fields: args.fields, detail: args.detail })
      const state = this.state(call.sessionId)
      const app = await this.resolveWindowIdentity(args.windowId, call.signal)
      const lease = await this.authorizeWindowApp(call, args.windowId, app, 'operate', state)
      const params: Record<string, unknown> = { windowId: args.windowId }
      if (args.maxNodes !== undefined) params.maxNodes = args.maxNodes
      if (args.maxDepth !== undefined) params.maxDepth = args.maxDepth
      if (selector) params.query = selector
      if (projection.fields) params.fields = projection.fields
      if (projection.detail) params.detail = projection.detail
      const result = await this.dispatchForState<RawObserve>(
        state,
        call.sessionId,
        lease,
        call.signal,
        'observe',
        params,
        { retryOnExit: true },
      )
      this.applyTarget(state, result.windowId, result.title, lease.app)
      state.snapshotId = result.snapshotId
      this.updateWindowDisplay(state, result)
      this.schedulePanelState(call.sessionId)
      return result
    } catch (error) {
      throw queryError(error)
    }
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
    const result = await this.dispatchForState<RawScreenshot>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'screenshot',
      params,
      { retryOnExit: true },
    )
    if (args.background) {
      // Background preview-rule captures never change the active target or its display state.
      this.recordPanelPreview(state, result.captureId, result.preview, result.capturedAt)
    } else {
      if (state.windowId !== result.windowId) this.applyTarget(state, result.windowId, undefined, lease.app)
      this.registerCapture(state, result)
      this.updateWindowDisplay(state, result)
    }
    this.schedulePanelState(call.sessionId)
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
      call.sessionId,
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
    const target = this.targetFrom(state, args.elementId, args.x, args.y, args.captureId)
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
    return this.dispatchForState<Record<string, unknown>>(state, call.sessionId, lease, call.signal, 'click', params)
  }

  async drag(call: CuaCall, args: DragArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const from = this.targetFrom(state, args.fromElementId, args.fromX, args.fromY, args.fromCaptureId)
    const to = this.targetFrom(state, args.toElementId, args.toX, args.toY, args.toCaptureId)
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
    return this.dispatchForState<Record<string, unknown>>(state, call.sessionId, lease, call.signal, 'drag', params)
  }

  async scroll(call: CuaCall, args: ScrollArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const hasAt = args.atElementId !== undefined || args.atX !== undefined || args.atY !== undefined
    let at: Record<string, unknown> | undefined
    if (hasAt) {
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY, args.atCaptureId)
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
    return this.dispatchForState<Record<string, unknown>>(state, call.sessionId, lease, call.signal, 'scroll', params)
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
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'typeText',
      { windowId, text },
    )
    this.updateImeState(state, result)
    return result
  }

  async pressKey(call: CuaCall, chord: string): Promise<Record<string, unknown>> {
    this.requireClient()
    validateKeyChord(chord)
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'pressKey',
      { windowId, chord },
    )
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
      call.sessionId,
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
      call.sessionId,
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

  async revokeSession(sessionId: string, appId: string): Promise<boolean> {
    const changed = await this.permissions.revokeSession(sessionId, appId)
    if (changed) this.schedulePanelState(sessionId)
    return changed
  }

  activeAppName(sessionId: string): string | null {
    return this.state(sessionId).app?.name ?? null
  }

  recordActivity(sessionId: string, entry: ActivityEntry): void {
    const state = this.state(sessionId)
    state.activity.push(entry)
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
    this.schedulePanelState(sessionId)
  }

  noteDesktopAvailability(available: boolean): void {
    this.desktopAvailable = available
    this.desktopAvailableForPid = this.client?.info?.pid ?? null
    this.scheduleAllPanelStates()
  }

  /** Record a tool/helper failure against the capability that owns its code. */
  recordError(error: unknown): void {
    const id = capabilityForError(error)
    if (!id) return
    const code = error instanceof CuaHelperError ? error.code : 'ERROR'
    const message = error instanceof Error ? error.message : String(error)
    this.lastErrors.set(id, { code, message, at: this.now() })
    this.scheduleAllPanelStates()
  }

  diagnostics(sessionId: string): CapabilityDiagnostic[] {
    const info = this.client?.info ?? null
    const now = this.now()
    const helper = this.client
    const running = helper?.running ?? false
    const entry = (
      id: CapabilityDiagnostic['id'],
      state: CapabilityDiagnostic['state'],
      reason?: string,
      detail?: string,
    ): CapabilityDiagnostic => {
      const lastError = this.lastErrors.get(id)
      return {
        id,
        state,
        ...(reason ? { reason } : {}),
        ...(detail ? { detail } : {}),
        lastCheckedAt: now,
        ...(lastError ? { lastError } : {}),
      }
    }
    const diagnostics: CapabilityDiagnostic[] = []
    if (this.problem) {
      diagnostics.push(entry('helper', 'unavailable', 'HELPER_UNSUPPORTED', this.problem))
    } else if (!info) {
      diagnostics.push(entry('helper', running ? 'unknown' : 'unavailable', 'HELPER_NOT_STARTED', 'Helper has not started yet.'))
    } else {
      diagnostics.push(entry('helper', 'ready', undefined, `helper v${info.helperVersion} (${info.arch}, build ${info.osBuild})`))
    }
    if (!info) {
      diagnostics.push(entry('desktop', 'unknown'))
      diagnostics.push(entry('capture', 'unknown'))
      diagnostics.push(entry('uia', 'unknown'))
      diagnostics.push(entry('input', 'unknown'))
      diagnostics.push(entry('metadata', 'unknown'))
    } else {
      const desktop = info.environment?.interactiveDesktop ?? info.capabilities.interactiveDesktop
      const effectiveDesktop = this.desktopAvailable !== null && this.desktopAvailableForPid === info.pid
        ? this.desktopAvailable
        : desktop
      const monitorDetail = describeMonitors(info.environment)
      diagnostics.push(effectiveDesktop
        ? entry('desktop', 'ready', undefined, monitorDetail ? `Interactive desktop · ${monitorDetail}` : 'Interactive desktop')
        : entry('desktop', 'unavailable', 'DESKTOP_LOCKED', 'Desktop is locked or not interactive'))
      const capture = info.capabilities.capture
      const backends = info.capabilities.captureBackends
      diagnostics.push(capture === 'wgc'
        ? entry('capture', 'ready', 'WGC', backends?.printWindow === false ? 'Windows Graphics Capture' : 'Windows Graphics Capture (PrintWindow fallback available)')
        : entry('capture', 'degraded', 'PRINTWINDOW_FALLBACK', 'Windows Graphics Capture is unavailable; using PrintWindow'))
      diagnostics.push(info.capabilities.uia
        ? entry('uia', 'ready', undefined, info.capabilities.uiaPatterns?.length
          ? `UI Automation: ${info.capabilities.uiaPatterns.join(', ')}`
          : 'UI Automation')
        : entry('uia', 'unavailable', 'UIA_UNAVAILABLE'))
      diagnostics.push(entry('input', 'ready', undefined, describeInput(info.capabilities)))
      const meta = info.capabilities.metadata
      if (meta) {
        const missing = [
          meta.aumid === false ? 'aumid' : '',
          meta.packageFamily === false ? 'packageFamily' : '',
          meta.ownerWindow === false ? 'ownerWindow' : '',
        ].filter((item) => item.length > 0)
        diagnostics.push(missing.length > 0
          ? entry('metadata', 'degraded', 'METADATA_PARTIAL', `Window metadata unavailable: ${missing.join(', ')}`)
          : entry('metadata', 'ready', undefined, 'AUMID, package family, and owner window metadata'))
      } else {
        diagnostics.push(info.capabilities.windowMetadata === false
          ? entry('metadata', 'unknown', 'METADATA_UNAVAILABLE', 'Helper does not report window metadata details')
          : entry('metadata', 'ready', undefined, 'AUMID, package family, and owner window metadata'))
      }
    }
    diagnostics.push(entry('preview', info ? 'ready' : 'unknown', undefined, 'Thumbnails via screenshot preview'))
    diagnostics.push(entry('clipboard', 'unavailable', 'NOT_IMPLEMENTED', 'Clipboard access is not implemented'))
    void sessionId
    return diagnostics
  }

  status(sessionId: string): PanelStatus {
    const state = this.state(sessionId)
    this.pruneCaptures(state)
    this.expireRules(state)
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
            ...(info.capabilities.dpiAwareness ? { dpiAwareness: info.capabilities.dpiAwareness } : {}),
            ...(info.capabilities.inputModes ? { inputModes: info.capabilities.inputModes } : {}),
          }
        : null,
      appId: state.app?.id ?? null,
      appName: state.app?.name ?? null,
      windowId: state.windowId,
      windowTitle: state.windowTitle,
      snapshotId: state.snapshotId,
      captureId: state.captureId,
      previewCaptureId: state.panelPreview?.captureId ?? null,
      preview: state.panelPreview?.preview ?? null,
      activity: state.activity.slice(-30),
      diagnostics: this.diagnostics(sessionId),
      rules: Array.from(state.rules.values()).map(ruleView),
      display: displayState(info?.environment),
      windowDisplay: state.windowDisplay,
      ime: state.ime,
    }
  }

  /** Current preview bytes for a session (optionally pinned to a captureId). */
  preview(sessionId: string, captureId?: unknown): PanelPreview | null {
    const state = this.state(sessionId)
    this.pruneCaptures(state)
    const previewId = state.panelPreview?.captureId ?? state.captureId
    if (typeof captureId === 'string' && captureId.length > 0 && captureId !== previewId) return null
    return state.panelPreview?.preview ?? null
  }

  listRules(sessionId: string): WatchRuleView[] {
    const state = this.state(sessionId)
    this.expireRules(state)
    return Array.from(state.rules.values()).map(ruleView)
  }

  setRule(sessionId: string, input: { selector?: unknown; intervalMs?: unknown; ttlMs?: unknown }): WatchRuleView {
    const state = this.state(sessionId)
    this.expireRules(state)
    let selector: Selector
    try {
      selector = normalizeSelector(input.selector, WINDOW_FIELDS, 100)
    } catch (error) {
      throw queryError(error)
    }
    if (!selector.where || selector.where.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'rule selector must include at least one where condition')
    }
    if (input.intervalMs !== undefined && typeof input.intervalMs !== 'number') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'intervalMs must be an integer')
    }
    if (input.ttlMs !== undefined && typeof input.ttlMs !== 'number') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'ttlMs must be an integer')
    }
    const interval = input.intervalMs === undefined ? 1000 : requireInteger(input.intervalMs, 'intervalMs')
    if (interval < RULE_MIN_INTERVAL_MS || interval > RULE_MAX_INTERVAL_MS) {
      throw new CuaHelperError('INVALID_ARGUMENT', `intervalMs must be between ${RULE_MIN_INTERVAL_MS} and ${RULE_MAX_INTERVAL_MS}`)
    }
    const ttl = input.ttlMs === undefined ? 60_000 : requireInteger(input.ttlMs, 'ttlMs')
    if (ttl < 1000 || ttl > RULE_MAX_TTL_MS) {
      throw new CuaHelperError('INVALID_ARGUMENT', `ttlMs must be between 1000 and ${RULE_MAX_TTL_MS}`)
    }
    const active = Array.from(state.rules.values()).filter((rule) => rule.state === 'active')
    if (active.length >= MAX_RULES) {
      throw new CuaHelperError('INVALID_ARGUMENT', `too many active preview rules (max ${MAX_RULES})`)
    }
    const now = this.now()
    const id = `r${++this.ruleSeq}`
    const rule: WatchRuleInternal = {
      id,
      selector,
      intervalMs: interval,
      createdAt: now,
      expiresAt: now + ttl,
      state: 'active',
    }
    rule.timer = setInterval(() => void this.runRule(sessionId, id), interval)
    ;(rule.timer as unknown as { unref?: () => void }).unref?.()
    rule.expiryTimer = setTimeout(() => {
      if (rule.state !== 'active') return
      this.stopRule(rule, 'expired')
      this.schedulePanelState(sessionId)
    }, ttl)
    ;(rule.expiryTimer as unknown as { unref?: () => void }).unref?.()
    state.rules.set(id, rule)
    while (state.rules.size > MAX_RULE_RECORDS) {
      const oldest = Array.from(state.rules.values()).find((candidate) => candidate.state !== 'active')
      if (!oldest) break
      state.rules.delete(oldest.id)
    }
    this.schedulePanelState(sessionId)
    void this.runRule(sessionId, id)
    return ruleView(rule)
  }

  deleteRule(sessionId: string, ruleId: string): boolean {
    if (typeof ruleId !== 'string' || ruleId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'ruleId is required')
    }
    const state = this.state(sessionId)
    const rule = state.rules.get(ruleId)
    if (!rule || rule.state !== 'active') return false
    this.stopRule(rule, 'stopped', 'user')
    this.schedulePanelState(sessionId)
    return true
  }

  private registerCapture(state: SessionState, result: RawScreenshot): void {
    const now = this.now()
    const record: CaptureRecord = {
      id: result.captureId,
      windowId: result.windowId,
      mimeType: result.mimeType,
      pixelWidth: result.pixelWidth,
      pixelHeight: result.pixelHeight,
      windowWidth: result.windowWidth,
      windowHeight: result.windowHeight,
      scale: result.scale,
      ...(result.bounds ? { bounds: result.bounds } : {}),
      ...(result.preview ? { preview: result.preview } : {}),
      createdAt: now,
      expiresAt: now + CAPTURE_TTL_MS,
    }
    state.captures.delete(record.id)
    state.captures.set(record.id, record)
    while (state.captures.size > MAX_CAPTURES) {
      const oldest = state.captures.keys().next().value
      if (oldest === undefined) break
      state.captures.delete(oldest)
    }
    state.captureId = record.id
    state.preview = result.preview
      ? {
          mimeType: result.preview.mimeType,
          data: result.preview.data,
          width: result.preview.width,
          height: result.preview.height,
          capturedAt: result.capturedAt,
        }
      : null
    this.recordPanelPreview(state, record.id, result.preview, result.capturedAt)
  }

  private recordPanelPreview(
    state: SessionState,
    captureId: string,
    preview: RawScreenshot['preview'],
    capturedAt: number,
  ): void {
    state.panelPreview = preview
      ? {
          captureId,
          preview: {
            mimeType: preview.mimeType,
            data: preview.data,
            width: preview.width,
            height: preview.height,
            capturedAt,
          },
        }
      : null
  }

  private pruneCaptures(state: SessionState): void {
    const now = this.now()
    for (const [id, capture] of state.captures) {
      if (capture.expiresAt > now) continue
      state.captures.delete(id)
      if (state.captureId === id) {
        state.captureId = null
        state.preview = null
      }
      if (state.panelPreview?.captureId === id) state.panelPreview = null
    }
  }

  private expireRules(state: SessionState): void {
    const now = this.now()
    let changed = false
    for (const rule of state.rules.values()) {
      if (rule.state === 'active' && now >= rule.expiresAt) {
        this.stopRule(rule, 'expired')
        changed = true
      }
    }
    if (changed) this.scheduleAllPanelStates()
  }

  private stopRule(rule: WatchRuleInternal, state: 'stopped' | 'expired', reason?: string): void {
    if (rule.timer) {
      clearInterval(rule.timer)
      rule.timer = undefined
    }
    if (rule.expiryTimer) {
      clearTimeout(rule.expiryTimer)
      rule.expiryTimer = undefined
    }
    rule.state = state
    if (reason) rule.reason = reason
  }

  private stopAllRules(sessionState: SessionState, reason: string, clear = false): void {
    for (const rule of sessionState.rules.values()) {
      if (rule.state === 'active') this.stopRule(rule, 'stopped', reason)
      else {
        this.stopRule(rule, rule.state, rule.reason)
      }
    }
    if (clear) sessionState.rules.clear()
  }

  private async runRule(sessionId: string, ruleId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    const rule = state?.rules.get(ruleId)
    if (!state || !rule || rule.state !== 'active' || rule.running) return
    if (this.now() >= rule.expiresAt) {
      this.stopRule(rule, 'expired')
      this.schedulePanelState(sessionId)
      return
    }
    rule.running = true
    try {
      if (!this.client) return
      const controller = new AbortController()
      const listed = await this.listWindows(controller.signal)
      const afterList = this.sessions.get(sessionId)?.rules.get(ruleId)
      if (!afterList || afterList.state !== 'active') return
      if (this.now() >= rule.expiresAt) {
        this.stopRule(afterList, 'expired')
        return
      }
      const matched = applySelector(listed.windows as unknown as Array<Record<string, unknown>>, rule.selector) as unknown as RawWindow[]
      const call: CuaCall = {
        sessionId,
        signal: controller.signal,
        approve: async () => ({ outcome: 'unavailable', reason: 'Preview rules require an existing app authorization.' }),
      }
      for (const window of matched.slice(0, 5)) {
        if (window.minimized) continue
        const beforeCapture = this.sessions.get(sessionId)?.rules.get(ruleId)
        if (!beforeCapture || beforeCapture.state !== 'active' || this.now() >= beforeCapture.expiresAt) return
        try {
          await this.screenshot(call, { windowId: window.windowId, background: true })
          rule.lastCaptureAt = this.now()
          rule.lastError = undefined
          break
        } catch (error) {
          if (isAccessLost(error)) {
            this.stopRule(rule, 'stopped', 'revoked')
            break
          }
          rule.lastError = error instanceof CuaHelperError ? error.code : 'ERROR'
        }
      }
      if (this.now() >= rule.expiresAt) this.stopRule(rule, 'expired')
    } catch (error) {
      rule.lastError = error instanceof CuaHelperError ? error.code : 'ERROR'
      if (isAccessLost(error)) this.stopRule(rule, 'stopped', 'revoked')
    } finally {
      rule.running = false
      this.schedulePanelState(sessionId)
    }
  }

  private scheduleAllPanelStates(): void {
    for (const sessionId of this.sessions.keys()) this.schedulePanelState(sessionId)
  }

  private schedulePanelState(sessionId: string): void {
    if (!this.publishPanelState) return
    this.panelDirty.add(sessionId)
    if (this.panelTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.panelTimers.delete(sessionId)
      void this.flushPanelState(sessionId)
    }, PANEL_STATE_DEBOUNCE_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.panelTimers.set(sessionId, timer)
  }

  private async flushPanelState(sessionId: string): Promise<void> {
    if (!this.panelDirty.has(sessionId)) return
    this.panelDirty.delete(sessionId)
    if (!this.sessions.has(sessionId)) return
    const state = this.state(sessionId)
    this.pruneCaptures(state)
    const status = this.status(sessionId)
    const sessionApps = await this.permissions.sessionState(sessionId).catch(() => [])
    if (this.panelDirty.has(sessionId)) return
    const { preview, previewCaptureId, ...rest } = status
    const previewRef = preview && previewCaptureId
      ? {
          captureId: previewCaptureId,
          mimeType: preview.mimeType,
          width: preview.width,
          height: preview.height,
          capturedAt: preview.capturedAt,
        }
      : null
    this.publishPanelState?.(sessionId, { status: { ...rest, previewRef }, sessionApps })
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
        if (oldest !== undefined) {
          const evicted = this.sessions.get(oldest)
          if (evicted) this.stopAllRules(evicted, 'evicted', true)
          this.sessions.delete(oldest)
        }
      }
      state = {
        windowId: null,
        windowTitle: null,
        app: null,
        snapshotId: null,
        captureId: null,
        preview: null,
        panelPreview: null,
        activity: [],
        captures: new Map(),
        rules: new Map(),
        ime: null,
        windowDisplay: null,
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
      state.panelPreview = null
      state.captures.clear()
      state.windowDisplay = null
      state.ime = null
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
    state.panelPreview = null
    state.captures.clear()
    state.windowDisplay = null
    state.ime = null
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
      for (const [sessionId, state] of this.sessions) {
        this.stopAllRules(state, 'helper_restarted')
        this.resetTarget(state)
        this.schedulePanelState(sessionId)
      }
      this.lastErrors.clear()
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
   *  stale snapshots/captures cannot be reused after a revocation. A display
   *  change for the active window invalidates observations/captures but keeps
   *  the target so the caller only has to re-observe. */
  private async dispatchForState<T>(
    state: SessionState,
    sessionId: string,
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
      } else if (
        error instanceof CuaHelperError
        && error.code === 'DISPLAY_CHANGED'
        && typeof params.windowId === 'string'
        && state.windowId === params.windowId
      ) {
        invalidateObservation(state)
        this.schedulePanelState(sessionId)
      }
      throw error
    }
  }

  private updateWindowDisplay(
    state: SessionState,
    result: { windowId?: string; dpi?: number; monitor?: MonitorInfo },
  ): void {
    if (result.windowId !== state.windowId) return
    if (typeof result.dpi !== 'number' || !Number.isFinite(result.dpi)) return
    const monitor = result.monitor
    if (!monitor || typeof monitor !== 'object') return
    state.windowDisplay = { dpi: result.dpi, monitor }
  }

  private updateImeState(state: SessionState, result: Record<string, unknown>): void {
    if (typeof result.inputMode !== 'string' || result.inputMode.length === 0) return
    state.ime = {
      inputMode: result.inputMode,
      keyboardLayout: typeof result.keyboardLayout === 'string' ? result.keyboardLayout : null,
      imeOpen: typeof result.imeOpen === 'boolean' ? result.imeOpen : null,
      imeLikely: result.imeLikely === true,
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
    captureId?: string,
  ): Record<string, unknown> | undefined {
    const hasElement = typeof elementId === 'string' && elementId.length > 0
    const hasX = typeof x === 'number'
    const hasY = typeof y === 'number'
    const hasCapture = typeof captureId === 'string' && captureId.length > 0
    if (hasElement && (hasX || hasY || hasCapture)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'Use either element_id or x/y, not both.')
    }
    if (hasElement) {
      return { snapshotId: this.requireSnapshot(state), elementId }
    }
    if (hasX || hasY || hasCapture) {
      if (!hasX || !hasY) throw new CuaHelperError('INVALID_ARGUMENT', 'Both x and y are required for a point target.')
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'x and y must be finite numbers.')
      }
      this.pruneCaptures(state)
      const id = hasCapture ? captureId : state.captureId
      if (!id) {
        throw new CuaHelperError(
          'OBSERVATION_REQUIRED',
          'Call cua_screenshot for the active window before using x/y.',
        )
      }
      const capture = state.captures.get(id)
      if (!capture || capture.windowId !== state.windowId) {
        throw new CuaHelperError(
          'STALE_SNAPSHOT',
          'The capture is unknown, expired, or belongs to another window; take a new screenshot.',
        )
      }
      return { captureId: capture.id, x, y }
    }
    return undefined
  }
}
function ruleView(rule: WatchRuleInternal): WatchRuleView {
  return {
    id: rule.id,
    selector: rule.selector,
    intervalMs: rule.intervalMs,
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    state: rule.state,
    ...(rule.reason ? { reason: rule.reason } : {}),
    ...(rule.lastCaptureAt !== undefined ? { lastCaptureAt: rule.lastCaptureAt } : {}),
    ...(rule.lastError ? { lastError: rule.lastError } : {}),
  }
}

function describeMonitors(environment: CuaHelperHelloResult['environment']): string | null {
  if (!environment || typeof environment.monitors !== 'number' || !Number.isFinite(environment.monitors)) return null
  const count = Math.max(0, Math.trunc(environment.monitors))
  const scales = Array.isArray(environment.monitorScales)
    ? environment.monitorScales
        .filter((value) => typeof value === 'number' && Number.isFinite(value))
        .map((value) => `${Math.round(value * 100)}%`)
    : []
  const pieces = [...scales]
  if (environment.mixedDpi === true) pieces.push('mixed DPI')
  const label = `${count} monitor${count === 1 ? '' : 's'}`
  return pieces.length > 0 ? `${label} (${pieces.join(', ')})` : label
}

function describeInput(capabilities: CuaHelperHelloResult['capabilities']): string {
  const foregroundOnly = capabilities.inputForegroundOnly !== false
  const modes = Array.isArray(capabilities.inputModes)
    ? capabilities.inputModes.filter((mode) => typeof mode === 'string' && mode.length > 0)
    : []
  const parts = [
    ...(foregroundOnly ? ['foreground only'] : []),
    ...modes,
  ]
  return parts.length > 0 ? `${capabilities.input} (${parts.join('; ')})` : capabilities.input
}

function displayState(environment: CuaHelperHelloResult['environment']): PanelDisplayState | null {
  if (!environment || typeof environment.monitors !== 'number' || !Number.isFinite(environment.monitors)) return null
  return {
    monitors: environment.monitors,
    primaryDpi: typeof environment.primaryDpi === 'number' && Number.isFinite(environment.primaryDpi)
      ? environment.primaryDpi
      : 0,
    mixedDpi: environment.mixedDpi === true,
    monitorScales: Array.isArray(environment.monitorScales)
      ? environment.monitorScales.filter((value) => typeof value === 'number' && Number.isFinite(value))
      : [],
  }
}

function capabilityForError(error: unknown): CapabilityDiagnostic['id'] | null {
  if (!(error instanceof CuaHelperError)) return null
  const code = error.code
  // Expected runtime state changes, not capability failures.
  if (code === 'DISPLAY_CHANGED' || code === 'OWNED_MODAL_OPEN' || code === 'WINDOW_CHANGED') return null
  if (code.startsWith('HELPER_') || code === 'UNSUPPORTED' || code === 'PROTOCOL_ERROR' || code === 'PROTOCOL_MISMATCH') return 'helper'
  if (code === 'NO_INTERACTIVE_DESKTOP') return 'desktop'
  if (code.startsWith('SCREENSHOT_') || code === 'WINDOW_MINIMIZED') return 'capture'
  if (code.startsWith('UIA_') || code.startsWith('ELEMENT_') || code === 'STALE_SNAPSHOT') return 'uia'
  if (code === 'INPUT_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'ACTIVATION_FAILED' || code === 'LAUNCH_FAILED') return 'input'
  return null
}
