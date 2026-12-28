import { existsSync, statSync } from 'node:fs'
import {
  CuaHelperClient,
  CuaHelperError,
  DEFAULT_MAX_IMAGE_SIDE,
  DEFAULT_MAX_SCREENSHOT_BYTES,
  type CuaHelperCallOptions,
  type CuaHelperClientOptions,
  type CuaHelperHelloResult,
  type CuaHelperInputExtras,
} from './helper-client.js'
import {
  appIdentityFromPath,
  appIdentityFromProcess,
  type AppIdentity,
} from './app-identity.js'
import {
  SCREEN_CAPTURE_IDENTITY,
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
  PanelMediaFrame,
  PanelOverlayView,
  PanelPreview,
  PanelStatus,
  PanelStreamState,
  PermissionStateView,
  ScreenStreamState,
  ScreenStreamTarget,
  ScreenStreamView,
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

export type { Bounds, MonitorInfo, PanelMediaFrame, ScreenStreamView }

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
  /** show_diff result from helper 0.7.0 (additive; absent on old helpers). */
  diff?: unknown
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
  showDiff?: boolean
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
  holdMs?: number
  relative?: boolean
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
  relative?: boolean
}

export interface ScrollArgs {
  dx?: number
  dy?: number
  atElementId?: string
  atX?: number
  atY?: number
  atCaptureId?: string
  relative?: boolean
}

export interface MoveArgs {
  elementId?: string
  x?: number
  y?: number
  captureId?: string
  relative?: boolean
}

export interface ToggleMouseArgs {
  button: MouseButton
  state: 'down' | 'up'
}

export interface KeyEventArgs {
  key: string
  state: 'down' | 'up'
}

export interface ListActionsArgs {
  elementId: string
}

export interface PerformActionArgs {
  elementId: string
  action: string
  argument?: Record<string, unknown>
}

export interface SelectTextArgs {
  elementId: string
  text: string
  prefix?: string
  suffix?: string
  selectionType?: 'text' | 'cursor_before' | 'cursor_after'
}

export interface LaunchArgs {
  path: string
  args?: string[]
  cwd?: string
}

/** One overlay annotation item in capture pixel coordinates (same space as
 *  click x/y on the referenced screenshot). */
export type AnnotateItem =
  | { kind: 'rect'; x: number; y: number; width: number; height: number; color?: string; strokeWidth?: number; fill?: boolean }
  | { kind: 'ellipse'; x: number; y: number; width: number; height: number; color?: string; strokeWidth?: number; fill?: boolean }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; color?: string; strokeWidth?: number }
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color?: string; strokeWidth?: number }
  | { kind: 'text'; x: number; y: number; text: string; color?: string; fontSize?: number }

export interface AnnotateArgs {
  items: AnnotateItem[]
  ttlMs?: number
  captureId?: string
}

export interface AnnotateResult {
  ids: string[]
  expiresAt: number
}

export type WatchTarget = 'window' | 'desktop' | 'monitor'

export interface WatchArgs {
  target?: unknown
  windowId?: unknown
  monitorId?: unknown
  fps?: unknown
  durationMs?: unknown
  maxFrames?: unknown
  maxSide?: unknown
}

/** One sampled frame of a `cua_watch` burst (base64 image data). */
export interface WatchFrame {
  index: number
  /** Milliseconds since the watch started when the frame was received. */
  tMs: number
  width: number
  height: number
  capturedAt: number
  mimeType: string
  data: string
  /** Identical consecutive samples skipped before this frame. */
  skipped: number
}

export type WatchStopReason = 'max_frames' | 'duration' | 'stream_stopped' | 'sample_limit'

export interface WatchResult {
  target: WatchTarget
  windowId?: string
  monitorId?: string
  fps: number
  durationMs: number
  frames: WatchFrame[]
  /** Total identical consecutive samples skipped across the burst. */
  skipped: number
  reason: WatchStopReason
}

/** Timing/limit options shared by both watch paths. */
interface WatchBurstOptions {
  fps: number
  durationMs: number
  maxFrames: number
  maxSide: number
}

/** Collects burst samples, collapsing identical consecutive image data. */
class WatchFrameCollector {
  readonly frames: WatchFrame[] = []
  skipped = 0
  private pendingSkipped = 0
  private lastData: string | null = null

  add(frame: Omit<WatchFrame, 'index' | 'skipped'>): void {
    if (frame.data === this.lastData) {
      this.pendingSkipped += 1
      this.skipped += 1
      return
    }
    this.frames.push({ index: this.frames.length, ...frame, skipped: this.pendingSkipped })
    this.pendingSkipped = 0
    this.lastData = frame.data
  }
}

/** Best-effort post-action frame attached when `actionFrame` is enabled. */
export interface ActionFrame {
  data: string
  mimeType: string
  width: number
  height: number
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
  /** Ask the helper to flash a pointer pulse / window border after inputs. */
  overlayFeedback?: boolean
  /** Attach one post-action frame to input tool results (default false). */
  actionFrame?: boolean
  publishPanelState?: (sessionId: string, state: PanelStreamState) => void
  /** Binary panel-media sink; absent on hosts without panel media. Returns
   *  true when the frame reached an active panel viewer. */
  publishPanelMedia?: (sessionId: string, frame: PanelMediaFrame) => boolean
}

export interface StartStreamArgs {
  target?: unknown
  monitorId?: unknown
  fps?: unknown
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
  /** Start time of the in-flight run; a tick that finds `running` past
   *  `RULE_RUN_TIMEOUT_MS` treats the run as stalled and disowns it. */
  runStartedAt: number
  /** Monotonic id of the current run; the next run bumps it, disowning the
   *  previous run so its late result can neither write rule state nor clear a
   *  newer run. */
  runToken: number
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

export interface SessionStreamInternal {
  streamId: string
  target: ScreenStreamTarget
  monitorId?: string
  fps: number
  width: number
  height: number
  seq: number
  state: ScreenStreamState
  reason?: string
  lastError?: { code: string; message: string } | null
  startedAt: number
  expiresAt: number
  lastWatchedAt: number
  timer?: ReturnType<typeof setTimeout>
  pulling: boolean
}

interface SessionState extends ObservationState {
  activity: ActivityEntry[]
  captures: Map<string, CaptureRecord>
  rules: Map<string, WatchRuleInternal>
  /** Latest text-input/IME state from typeText. */
  ime: ImeState | null
  /** Panel-initiated live screen stream (one per session, independent of app grants). */
  stream: SessionStreamInternal | null
  /** Screen annotations this session created: overlay element id -> expiry. */
  overlay: Map<string, number> | null
  /** Keys/buttons this session currently holds down (helper `held` names). */
  heldInputs: string[]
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
/** A tick that finds the previous run still in flight after this long treats
 *  it as stalled: the stall is reported as `RULE_TIMEOUT` and a fresh run
 *  starts instead of the rule going silent for the rest of its TTL. A
 *  panel-created rule matches one window (`limit: 1`), so a normal run is one
 *  listWindows + one screenshot, each bounded by its helper timeout (10 s,
 *  plus the 1 s cancel grace); a broader selector can legitimately take
 *  longer and is simply retried on the next tick. */
export const RULE_RUN_TIMEOUT_MS = 25_000
export const STREAM_IDLE_STOP_MS = 10_000
export const STREAM_MAX_TTL_MS = 30 * 60_000
export const STREAM_PULL_MIN_MS = 100
const STREAM_DEFAULT_FPS = 4
const STREAM_MIN_FPS = 1
const STREAM_MAX_FPS = 8
const STREAM_MAX_SIDE = 480
const STREAM_QUALITY = 60
const STREAM_MAX_FRAME_BYTES = 131_072
export const WATCH_DEFAULT_FPS = 2
const WATCH_MIN_FPS = 1
const WATCH_MAX_FPS = 4
export const WATCH_DEFAULT_DURATION_MS = 1500
const WATCH_MIN_DURATION_MS = 500
const WATCH_MAX_DURATION_MS = 5000
export const WATCH_DEFAULT_MAX_FRAMES = 4
const WATCH_MAX_FRAMES = 8
const WATCH_DEFAULT_MAX_SIDE = 480
const WATCH_MAX_SIDE_MIN = 160
const WATCH_MAX_SIDE_MAX = 960
/** Extra wait for the first stream frame (WGC startup) beyond durationMs. */
const WATCH_FIRST_FRAME_GRACE_MS = 1500
/** Window watch samples are real screenshots and each creates a helper capture
 *  record (the helper keeps the latest 32 globally); cap the samples so a long
 *  static burst cannot churn the helper capture store. */
const WATCH_MAX_WINDOW_SAMPLES = 12
const ACTION_FRAME_MAX_SIDE = 480
const STREAM_RESTART_ERROR_CODES: ReadonlySet<string> = new Set([
  'HELPER_EXITED',
  'HELPER_DISPOSED',
  'HELPER_HUNG',
  'STREAM_NOT_FOUND',
])

interface RawStreamStartResult {
  streamId?: unknown
  target?: unknown
  monitorId?: unknown
  fps?: unknown
  width?: unknown
  height?: unknown
}

interface RawStreamFrameResult {
  streamId?: unknown
  active?: unknown
  state?: unknown
  reason?: unknown
  seq?: unknown
  width?: unknown
  height?: unknown
  mimeType?: unknown
  capturedAt?: unknown
  data?: unknown
  error?: unknown
}

function streamErrorInfo(error: unknown): { code: string; message: string } {
  if (error instanceof CuaHelperError) return { code: error.code, message: error.message }
  if (error instanceof Error) return { code: 'ERROR', message: error.message }
  return { code: 'ERROR', message: String(error) }
}

function parseStreamError(value: unknown): { code: string; message: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const code = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'STREAM_ERROR'
  const message = typeof record.message === 'string' && record.message.length > 0
    ? record.message
    : 'Screen stream failed.'
  return { code, message }
}

function screenStreamView(stream: SessionStreamInternal): ScreenStreamView {
  return {
    active: stream.state === 'starting' || stream.state === 'active',
    state: stream.state,
    target: stream.target,
    monitorId: stream.monitorId ?? null,
    fps: stream.fps,
    width: stream.width,
    height: stream.height,
    seq: stream.seq,
    startedAt: stream.startedAt,
    expiresAt: stream.expiresAt,
    ...(stream.reason ? { reason: stream.reason } : {}),
    lastError: stream.lastError ?? null,
  }
}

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

function watchInteger(value: unknown, field: string, min: number, max: number, fallback: number): number {
  return optionalIntegerInRange(value, field, min, max) ?? fallback
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new CuaHelperError('CANCELLED', 'Request cancelled')
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const MOUSE_BUTTONS: ReadonlySet<string> = new Set(['left', 'right', 'middle'])
/** Named UIA pattern actions accepted by cua_perform_action (helper
 *  PatternActions table); validated here before any approval prompt. */
export const PATTERN_ACTIONS: ReadonlySet<string> = new Set([
  'Invoke.Invoke',
  'Toggle.Toggle',
  'SelectionItem.Select',
  'SelectionItem.AddToSelection',
  'SelectionItem.RemoveFromSelection',
  'ExpandCollapse.Expand',
  'ExpandCollapse.Collapse',
  'ScrollItem.ScrollIntoView',
  'Value.SetValue',
  'RangeValue.SetValue',
  'Scroll.SetScrollPercent',
  'Scroll.Scroll',
])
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

const OVERLAY_KINDS: ReadonlySet<string> = new Set(['rect', 'ellipse', 'arrow', 'line', 'text'])
const OVERLAY_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const ANNOTATE_MAX_ITEMS = 16
const ANNOTATE_DEFAULT_TTL_MS = 10_000
const ANNOTATE_MIN_TTL_MS = 200
const ANNOTATE_MAX_TTL_MS = 60_000
const ANNOTATE_MAX_TEXT = 200
const ANNOTATE_MAX_DIMENSION = 20_000
const ANNOTATE_MAX_PIXELS = 16_000_000

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CuaHelperError('INVALID_ARGUMENT', `${field} must be a finite number`)
  }
  return value
}

function optionalIntegerInRange(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new CuaHelperError('INVALID_ARGUMENT', `${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

function optionalOverlayColor(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !OVERLAY_COLOR_RE.test(value)) {
    throw new CuaHelperError('INVALID_ARGUMENT', `${field} must be a #rrggbb color`)
  }
  return value
}

function normalizeAnnotateItems(raw: unknown): AnnotateItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CuaHelperError('INVALID_ARGUMENT', 'items must be a non-empty array of annotations')
  }
  if (raw.length > ANNOTATE_MAX_ITEMS) {
    throw new CuaHelperError('INVALID_ARGUMENT', `at most ${ANNOTATE_MAX_ITEMS} annotation items are allowed per call`)
  }
  return raw.map((entry, index): AnnotateItem => {
    const prefix = `items[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CuaHelperError('INVALID_ARGUMENT', `${prefix} must be an object`)
    }
    const item = entry as Record<string, unknown>
    const kind = item.kind
    if (typeof kind !== 'string' || !OVERLAY_KINDS.has(kind)) {
      throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.kind must be one of: rect, ellipse, arrow, line, text`)
    }
    const color = optionalOverlayColor(item.color, `${prefix}.color`)
    if (kind === 'rect' || kind === 'ellipse') {
      const width = finiteNumber(item.width, `${prefix}.width`)
      const height = finiteNumber(item.height, `${prefix}.height`)
      if (width <= 0 || height <= 0 || width > ANNOTATE_MAX_DIMENSION || height > ANNOTATE_MAX_DIMENSION) {
        throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.width and height must be between 1 and ${ANNOTATE_MAX_DIMENSION}`)
      }
      if (width * height > ANNOTATE_MAX_PIXELS) {
        throw new CuaHelperError('INVALID_ARGUMENT', `${prefix} covers too many pixels (max ${ANNOTATE_MAX_PIXELS})`)
      }
      const strokeWidth = optionalIntegerInRange(item.strokeWidth, `${prefix}.strokeWidth`, 1, 16)
      if (item.fill !== undefined && typeof item.fill !== 'boolean') {
        throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.fill must be a boolean`)
      }
      return {
        kind: kind === 'rect' ? 'rect' : 'ellipse',
        x: finiteNumber(item.x, `${prefix}.x`),
        y: finiteNumber(item.y, `${prefix}.y`),
        width,
        height,
        ...(color ? { color } : {}),
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
        ...(typeof item.fill === 'boolean' ? { fill: item.fill } : {}),
      }
    }
    if (kind === 'line' || kind === 'arrow') {
      const x1 = finiteNumber(item.x1, `${prefix}.x1`)
      const y1 = finiteNumber(item.y1, `${prefix}.y1`)
      const x2 = finiteNumber(item.x2, `${prefix}.x2`)
      const y2 = finiteNumber(item.y2, `${prefix}.y2`)
      if (x1 === x2 && y1 === y2) {
        throw new CuaHelperError('INVALID_ARGUMENT', `${prefix} line endpoints must differ`)
      }
      const strokeWidth = optionalIntegerInRange(item.strokeWidth, `${prefix}.strokeWidth`, 1, 16)
      return {
        kind: kind === 'line' ? 'line' : 'arrow',
        x1,
        y1,
        x2,
        y2,
        ...(color ? { color } : {}),
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
      }
    }
    if (typeof item.text !== 'string' || item.text.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.text must be a non-empty string`)
    }
    if (item.text.length > ANNOTATE_MAX_TEXT) {
      throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.text must be at most ${ANNOTATE_MAX_TEXT} characters`)
    }
    if (/[\r\n]/.test(item.text)) {
      throw new CuaHelperError('INVALID_ARGUMENT', `${prefix}.text must be a single line`)
    }
    const fontSize = optionalIntegerInRange(item.fontSize, `${prefix}.fontSize`, 10, 48)
    return {
      kind: 'text',
      x: finiteNumber(item.x, `${prefix}.x`),
      y: finiteNumber(item.y, `${prefix}.y`),
      text: item.text,
      ...(color ? { color } : {}),
      ...(fontSize !== undefined ? { fontSize } : {}),
    }
  })
}

export class ComputerUseService {
  private readonly client: HelperClient | null
  private readonly problem: string | null
  private readonly exists: (path: string) => boolean
  private readonly isDirectory: (path: string) => boolean
  private readonly overlayFeedback: boolean
  private readonly actionFrameEnabled: boolean
  private readonly permissions: AppPermissionService
  private readonly sessions = new Map<string, SessionState>()
  private readonly windowApps = new Map<string, AppIdentity | null>()
  private readonly iconCache = new Map<string, string | null>()
  private windowCachePid: number | null = null
  private desktopAvailable: boolean | null = null
  private desktopAvailableForPid: number | null = null
  private readonly now: () => number
  private readonly publishPanelState?: (sessionId: string, state: PanelStreamState) => void
  private readonly publishPanelMedia?: (sessionId: string, frame: PanelMediaFrame) => boolean
  private readonly panelTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly overlayExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly panelDirty = new Set<string>()
  private readonly lastErrors = new Map<CapabilityDiagnostic['id'], { code: string; message: string; at: number }>()
  private ruleSeq = 0

  constructor(options: ComputerUseServiceOptions) {
    const platform = options.platform ?? process.platform
    const exists = options.exists ?? existsSync
    this.now = options.now ?? (() => Date.now())
    this.overlayFeedback = options.overlayFeedback !== false
    this.actionFrameEnabled = options.actionFrame === true
    this.publishPanelState = options.publishPanelState
    this.publishPanelMedia = options.publishPanelMedia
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
        this.releaseHeldInputs(sessionId)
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
    for (const state of this.sessions.values()) {
      const stream = state.stream
      if (!stream) continue
      this.clearStreamTimer(stream)
      if (this.isStreamActive(stream)) {
        stream.state = 'stopped'
        stream.reason = 'disposed'
        // Best-effort, fire-and-catch: dispose must not wait on the helper.
        if (client) void client.call('streamStop', { streamId: stream.streamId }).catch(() => undefined)
      }
    }
    for (const timer of this.panelTimers.values()) clearTimeout(timer)
    this.panelTimers.clear()
    for (const timer of this.overlayExpiryTimers.values()) clearTimeout(timer)
    this.overlayExpiryTimers.clear()
    this.panelDirty.clear()
    for (const sessionId of this.sessions.keys()) {
      this.releaseHeldInputs(sessionId)
    }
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
      if (args.showDiff === true) {
        params.showDiff = true
        if (state.snapshotId) params.baselineSnapshotId = state.snapshotId
      }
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

  /** Sample a bounded burst of frames for the model (`cua_watch`). Window
   *  targets reuse the per-application grant; desktop/monitor targets need the
   *  synthetic screen-capture grant. All arguments are validated before any
   *  approval prompt, and nothing here touches the panel stream, the active
   *  target, or the capture LRU. */
  async watch(call: CuaCall, args: WatchArgs = {}): Promise<WatchResult> {
    const targetValue = args.target === undefined ? 'window' : args.target
    if (targetValue !== 'window' && targetValue !== 'desktop' && targetValue !== 'monitor') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'target must be "window", "desktop", or "monitor"')
    }
    const target: WatchTarget = targetValue
    let windowId: string | undefined
    let monitorId: string | undefined
    if (target === 'window') {
      if (args.monitorId !== undefined) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'monitorId is only valid when target is "monitor"')
      }
      if (args.windowId !== undefined) {
        if (typeof args.windowId !== 'string' || args.windowId.trim().length === 0) {
          throw new CuaHelperError('INVALID_ARGUMENT', 'windowId must be a non-empty string')
        }
        windowId = args.windowId.trim()
      }
    } else if (target === 'monitor') {
      if (args.windowId !== undefined) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'windowId is only valid when target is "window"')
      }
      if (typeof args.monitorId !== 'string' || args.monitorId.trim().length === 0) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'monitorId is required when target is "monitor"')
      }
      monitorId = args.monitorId.trim()
    } else {
      if (args.windowId !== undefined) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'windowId is only valid when target is "window"')
      }
      if (args.monitorId !== undefined) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'monitorId is only valid when target is "monitor"')
      }
    }
    const fps = watchInteger(args.fps, 'fps', WATCH_MIN_FPS, WATCH_MAX_FPS, WATCH_DEFAULT_FPS)
    const durationMs = watchInteger(
      args.durationMs,
      'durationMs',
      WATCH_MIN_DURATION_MS,
      WATCH_MAX_DURATION_MS,
      WATCH_DEFAULT_DURATION_MS,
    )
    const maxFrames = watchInteger(args.maxFrames, 'maxFrames', 1, WATCH_MAX_FRAMES, WATCH_DEFAULT_MAX_FRAMES)
    const maxSide = watchInteger(
      args.maxSide,
      'maxSide',
      WATCH_MAX_SIDE_MIN,
      WATCH_MAX_SIDE_MAX,
      WATCH_DEFAULT_MAX_SIDE,
    )
    const burst: WatchBurstOptions = { fps, durationMs, maxFrames, maxSide }
    if (target === 'window') {
      return this.watchWindow(call, { windowId, ...burst })
    }
    return this.watchScreen(call, { target, monitorId, ...burst })
  }

  private async watchWindow(
    call: CuaCall,
    options: WatchBurstOptions & { windowId?: string },
  ): Promise<WatchResult> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const windowId = options.windowId ?? this.requireActiveWindow(state)
    const app = state.windowId === windowId && state.app
      ? state.app
      : await this.resolveWindowIdentity(windowId, call.signal)
    const lease = await this.authorizeWindowApp(call, windowId, app, 'operate', state)
    const started = this.now()
    const deadline = started + options.durationMs
    const interval = Math.max(1, Math.round(1000 / options.fps))
    const collector = new WatchFrameCollector()
    let nextAt = started
    let samples = 0
    while (collector.frames.length < options.maxFrames && samples < WATCH_MAX_WINDOW_SAMPLES) {
      const now = this.now()
      if (collector.frames.length > 0 && now >= deadline) break
      if (now < nextAt) {
        await delay(Math.min(nextAt, deadline) - now, call.signal)
        if (collector.frames.length > 0 && this.now() >= deadline) break
      }
      const shot = await this.dispatchForState<RawScreenshot>(
        state,
        call.sessionId,
        lease,
        call.signal,
        'screenshot',
        { windowId, maxSide: options.maxSide },
        { retryOnExit: true },
      )
      samples += 1
      const t = this.now()
      collector.add({
        tMs: Math.max(0, t - started),
        width: shot.pixelWidth,
        height: shot.pixelHeight,
        capturedAt: shot.capturedAt,
        mimeType: shot.mimeType,
        data: shot.data,
      })
      nextAt = t + interval
    }
    const reason: WatchStopReason = collector.frames.length >= options.maxFrames
      ? 'max_frames'
      : samples >= WATCH_MAX_WINDOW_SAMPLES ? 'sample_limit' : 'duration'
    if (collector.frames.length === 0) {
      throw new CuaHelperError(
        'NO_FRAMES',
        `No window frames were captured within ${options.durationMs} ms; retry with a longer duration_ms.`,
      )
    }
    return {
      target: 'window',
      windowId,
      fps: options.fps,
      durationMs: options.durationMs,
      frames: collector.frames,
      skipped: collector.skipped,
      reason,
    }
  }

  private async watchScreen(
    call: CuaCall,
    options: WatchBurstOptions & { target: 'desktop' | 'monitor'; monitorId?: string },
  ): Promise<WatchResult> {
    const client = this.requireClient()
    if (client.info === null) {
      // Watch may be the first helper call of the session; start the helper
      // (hello) so the stream capability check reads real capabilities.
      await client.call('ping', {}, { signal: call.signal })
    }
    if (client.info?.capabilities.stream?.supported !== true) {
      throw new CuaHelperError(
        'STREAM_UNSUPPORTED',
        'Screen capture streaming is not supported by this helper; update the helper.',
      )
    }
    if (options.target === 'monitor' && options.monitorId) {
      // Validate against the reported monitors before asking for screen access.
      const displays = client.info.environment?.displays
      if (
        Array.isArray(displays)
        && displays.length > 0
        && !displays.some((display) => display.id === options.monitorId)
      ) {
        throw new CuaHelperError(
          'INVALID_ARGUMENT',
          `monitorId must be one of the reported monitor ids: ${displays.map((display) => display.id).join(', ')}`,
        )
      }
    }
    const lease = await this.authorizeApp(call, SCREEN_CAPTURE_IDENTITY, 'screen')
    const params: Record<string, unknown> = {
      target: options.target,
      fps: options.fps,
      maxSide: options.maxSide,
      quality: STREAM_QUALITY,
      maxFrameBytes: STREAM_MAX_FRAME_BYTES,
    }
    if (options.monitorId) params.monitorId = options.monitorId
    return this.permissions.runLease(lease, call.signal, async (leaseSignal) => {
      let streamId: string | null = null
      try {
        const started = this.now()
        const startResult = await client.call<RawStreamStartResult>('streamStart', params, { signal: leaseSignal })
        if (
          !startResult
          || typeof startResult !== 'object'
          || typeof startResult.streamId !== 'string'
          || startResult.streamId.length === 0
        ) {
          throw new CuaHelperError('PROTOCOL_ERROR', 'Helper streamStart did not return a stream id.')
        }
        streamId = startResult.streamId
        const nominalWidth = typeof startResult.width === 'number' && Number.isFinite(startResult.width)
          ? Math.trunc(startResult.width)
          : 0
        const nominalHeight = typeof startResult.height === 'number' && Number.isFinite(startResult.height)
          ? Math.trunc(startResult.height)
          : 0
        const resultMonitorId = typeof startResult.monitorId === 'string' && startResult.monitorId.length > 0
          ? startResult.monitorId
          : options.monitorId
        const deadline = started + options.durationMs
        const firstDeadline = deadline + WATCH_FIRST_FRAME_GRACE_MS
        const pollInterval = Math.max(50, Math.round(500 / options.fps))
        const collector = new WatchFrameCollector()
        let seq = 0
        let nextPollAt = started
        let reason: WatchStopReason = 'duration'
        while (collector.frames.length < options.maxFrames) {
          const endAt = collector.frames.length === 0 ? firstDeadline : deadline
          const now = this.now()
          if (now >= endAt) break
          if (now < nextPollAt) {
            await delay(Math.min(nextPollAt, endAt) - now, leaseSignal)
            if (this.now() >= (collector.frames.length === 0 ? firstDeadline : deadline)) break
          }
          const result = await client.call<RawStreamFrameResult>(
            'streamFrame',
            { streamId, sinceSeq: seq },
            { signal: leaseSignal },
          )
          const rawState = typeof result?.state === 'string' ? result.state : undefined
          const resultError = parseStreamError(result?.error)
          if (typeof result?.seq === 'number' && Number.isFinite(result.seq)) {
            seq = Math.max(seq, Math.trunc(result.seq))
          }
          if (rawState === 'error' || resultError !== null) {
            throw new CuaHelperError(
              resultError?.code ?? 'STREAM_ERROR',
              resultError?.message ?? 'Screen capture stream failed.',
            )
          }
          if (rawState === 'stopped' || (result?.active === false && rawState !== 'starting' && rawState !== 'active')) {
            // The helper reports desktop lock and monitor changes as a stopped
            // stream with a reason (no error object); surface them as errors.
            const stopReason = typeof result?.reason === 'string' ? result.reason : ''
            if (stopReason === 'desktop_locked') {
              throw new CuaHelperError('NO_INTERACTIVE_DESKTOP', 'The desktop is locked or not interactive.')
            }
            if (stopReason === 'monitor_changed') {
              throw new CuaHelperError(
                'DISPLAY_CHANGED',
                'The display layout changed while watching; take a new screenshot.',
              )
            }
            reason = 'stream_stopped'
            break
          }
          const data = typeof result?.data === 'string' && result.data.length > 0 ? result.data : null
          if (data !== null) {
            const t = this.now()
            collector.add({
              tMs: Math.max(0, t - started),
              width: typeof result?.width === 'number' && Number.isFinite(result.width)
                ? Math.trunc(result.width)
                : nominalWidth,
              height: typeof result?.height === 'number' && Number.isFinite(result.height)
                ? Math.trunc(result.height)
                : nominalHeight,
              capturedAt: typeof result?.capturedAt === 'number' && Number.isFinite(result.capturedAt)
                ? result.capturedAt
                : t,
              mimeType: typeof result?.mimeType === 'string' && result.mimeType.length > 0
                ? result.mimeType
                : 'image/jpeg',
              data,
            })
          }
          nextPollAt = this.now() + pollInterval
        }
        if (collector.frames.length >= options.maxFrames) reason = 'max_frames'
        if (collector.frames.length === 0) {
          throw new CuaHelperError(
            'NO_FRAMES',
            `No screen frames were captured within ${options.durationMs} ms; retry with a longer duration_ms.`,
          )
        }
        return {
          target: options.target,
          ...(resultMonitorId ? { monitorId: resultMonitorId } : {}),
          fps: options.fps,
          durationMs: options.durationMs,
          frames: collector.frames,
          skipped: collector.skipped,
          reason,
        }
      } finally {
        // Stop even when the lease was aborted (revocation / cancellation):
        // no signal, short helper timeout, best effort.
        if (streamId) await client.call('streamStop', { streamId }).catch(() => undefined)
      }
    })
  }

  /** One post-action frame for input tool results when `actionFrame` is on.
   *  Best effort: returns null on any failure and never changes the target,
   *  the capture LRU, the preview, or panel state (direct helper screenshot,
   *  no preview bytes). */
  async actionFrame(call: CuaCall): Promise<ActionFrame | null> {
    if (!this.actionFrameEnabled) return null
    try {
      const state = this.state(call.sessionId)
      if (!state.windowId || !state.app) return null
      const windowId = state.windowId
      const lease = await this.authorizeWindowApp(call, windowId, state.app, 'operate', state)
      const shot = await this.dispatchForState<RawScreenshot>(
        state,
        call.sessionId,
        lease,
        call.signal,
        'screenshot',
        { windowId, maxSide: ACTION_FRAME_MAX_SIDE },
        { retryOnExit: true },
      )
      return {
        data: shot.data,
        mimeType: shot.mimeType,
        width: shot.pixelWidth,
        height: shot.pixelHeight,
      }
    } catch {
      return null
    }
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
    if (args.holdMs !== undefined) {
      requireInteger(args.holdMs, 'holdMs')
      if (args.holdMs < 0 || args.holdMs > 5000) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'holdMs must be between 0 and 5000')
      }
    }
    if (args.relative === true) await this.ensureInputExtras(call, 'relative')
    if (args.holdMs !== undefined && args.holdMs > 0) await this.ensureInputExtras(call, 'holdMs')
    const target = this.targetFrom(state, args.elementId, args.x, args.y, args.captureId, args.relative === true)
    if (!target) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide element_id or x and y for the click point.')
    validateMouseButton(args.button)
    validateModifiers(args.modifiers)
    if (args.count !== undefined) {
      requireInteger(args.count, 'count')
      if (args.count < 1 || args.count > 3) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'count must be between 1 and 3')
      }
    }
    const params: Record<string, unknown> = { windowId, target, owner: call.sessionId }
    if (args.button !== undefined) params.button = args.button
    if (args.count !== undefined) params.count = args.count
    if (args.modifiers && args.modifiers.length > 0) params.modifiers = args.modifiers
    if (args.holdMs !== undefined) params.holdMs = args.holdMs
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const holdBudget = 5_000 + (args.holdMs ?? 0) * (args.count ?? 1) + 2_000
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'click',
      params,
      { timeoutMs: holdBudget },
    )
    this.trackHeld(state, result)
    return result
  }

  async drag(call: CuaCall, args: DragArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    if (args.relative === true) await this.ensureInputExtras(call, 'relative')
    const from = this.targetFrom(
      state,
      args.fromElementId,
      args.fromX,
      args.fromY,
      args.fromCaptureId,
      args.relative === true,
    )
    const to = this.targetFrom(
      state,
      args.toElementId,
      args.toX,
      args.toY,
      args.toCaptureId,
      args.relative === true,
    )
    if (!from || !to) {
      throw new CuaHelperError(
        'INVALID_ARGUMENT',
        'Provide from_element_id or from_x/from_y, and to_element_id or to_x/to_y.',
      )
    }
    validateMouseButton(args.button)
    if (args.durationMs !== undefined) requireInteger(args.durationMs, 'durationMs')
    const params: Record<string, unknown> = { windowId, from, to, owner: call.sessionId }
    if (args.button !== undefined) params.button = args.button
    if (args.durationMs !== undefined) params.durationMs = args.durationMs
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'drag',
      params,
    )
    this.trackHeld(state, result)
    return result
  }

  async scroll(call: CuaCall, args: ScrollArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const hasAt = args.atElementId !== undefined || args.atX !== undefined || args.atY !== undefined
    let at: Record<string, unknown> | undefined
    if (hasAt) {
      if (args.relative === true) await this.ensureInputExtras(call, 'relative')
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY, args.atCaptureId, args.relative === true)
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
    const params: Record<string, unknown> = { windowId, owner: call.sessionId }
    if (args.dx !== undefined) params.dx = args.dx
    if (args.dy !== undefined) params.dy = args.dy
    if (at) params.at = at
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'scroll',
      params,
    )
    this.trackHeld(state, result)
    return result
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
    const params: Record<string, unknown> = { windowId, text, owner: call.sessionId }
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'typeText',
      params,
    )
    this.updateImeState(state, result)
    this.trackHeld(state, result)
    return result
  }

  async pressKey(call: CuaCall, chord: string): Promise<Record<string, unknown>> {
    this.requireClient()
    validateKeyChord(chord)
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    const lease = await this.authorizeActive(call, app, state)
    const params: Record<string, unknown> = { windowId, chord, owner: call.sessionId }
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'pressKey',
      params,
    )
    this.trackHeld(state, result)
    return result
  }

  async move(call: CuaCall, args: MoveArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    if (args.relative === true) await this.ensureInputExtras(call, 'relative')
    const target = this.targetFrom(state, args.elementId, args.x, args.y, args.captureId, args.relative === true)
    if (!target) throw new CuaHelperError('INVALID_ARGUMENT', 'Provide element_id or x and y for the move point.')
    await this.ensureInputExtras(call, 'mouseMove')
    const params: Record<string, unknown> = { windowId, target, owner: call.sessionId }
    if (this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'mouseMove',
      params,
    )
    this.trackHeld(state, result)
    return result
  }

  async toggleMouse(call: CuaCall, args: ToggleMouseArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    validateMouseButton(args.button)
    if (args.state !== 'down' && args.state !== 'up') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'state must be "down" or "up"')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    await this.ensureInputExtras(call, 'toggleMouse')
    const params: Record<string, unknown> = {
      windowId,
      button: args.button,
      state: args.state,
      owner: call.sessionId,
    }
    if (args.state === 'down' && this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'toggleMouse',
      params,
    )
    this.trackHeld(state, result)
    return result
  }

  async keyEvent(call: CuaCall, args: KeyEventArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof args.key !== 'string' || args.key.trim().length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'key must be a non-empty key name')
    }
    if (args.state !== 'down' && args.state !== 'up') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'state must be "down" or "up"')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    await this.ensureInputExtras(call, 'keyEvent')
    const params: Record<string, unknown> = {
      windowId,
      key: args.key.trim(),
      state: args.state,
      owner: call.sessionId,
    }
    if (args.state === 'down' && this.overlayFeedbackEnabled()) params.feedback = true
    const lease = await this.authorizeActive(call, app, state)
    const result = await this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'sendKeyEvent',
      params,
    )
    this.trackHeld(state, result)
    return result
  }

  async show(call: CuaCall, windowId?: string): Promise<Record<string, unknown>> {
    this.requireClient()
    if (windowId !== undefined && (typeof windowId !== 'string' || windowId.trim().length === 0)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'windowId must be a non-empty string')
    }
    const state = this.state(call.sessionId)
    const target = windowId !== undefined ? windowId.trim() : this.requireActiveWindow(state)
    await this.ensureInputExtras(call, 'show')
    const app = state.windowId === target && state.app
      ? state.app
      : await this.resolveWindowIdentity(target, call.signal)
    const lease = await this.authorizeWindowApp(call, target, app, 'operate', state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'showWindow',
      { windowId: target },
    )
  }

  async listActions(call: CuaCall, args: ListActionsArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof args.elementId !== 'string' || args.elementId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'element_id is required')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    await this.ensureUiaActions(call)
    const snapshotId = this.requireSnapshot(state)
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'listActions',
      { windowId, snapshotId, elementId: args.elementId },
    )
  }

  async performAction(call: CuaCall, args: PerformActionArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof args.elementId !== 'string' || args.elementId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'element_id is required')
    }
    if (typeof args.action !== 'string' || args.action.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'action is required')
    }
    if (!PATTERN_ACTIONS.has(args.action)) {
      throw new CuaHelperError(
        'INVALID_ARGUMENT',
        `Unknown action "${args.action}"; call cua_list_actions for the supported action names`,
      )
    }
    if (
      args.argument !== undefined
      && (args.argument === null || typeof args.argument !== 'object' || Array.isArray(args.argument))
    ) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'argument must be an object')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    await this.ensureUiaActions(call)
    const snapshotId = this.requireSnapshot(state)
    const params: Record<string, unknown> = {
      windowId,
      snapshotId,
      elementId: args.elementId,
      action: args.action,
    }
    if (args.argument !== undefined) params.argument = args.argument
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'performAction',
      params,
    )
  }

  async selectText(call: CuaCall, args: SelectTextArgs): Promise<Record<string, unknown>> {
    this.requireClient()
    if (typeof args.elementId !== 'string' || args.elementId.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'element_id is required')
    }
    if (typeof args.text !== 'string' || args.text.length === 0) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'text must not be empty')
    }
    if (args.text.length > 2000) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'text exceeds 2000 characters')
    }
    if (args.prefix !== undefined && (typeof args.prefix !== 'string' || args.prefix.length > 500)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'prefix must be a string of at most 500 characters')
    }
    if (args.suffix !== undefined && (typeof args.suffix !== 'string' || args.suffix.length > 500)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'suffix must be a string of at most 500 characters')
    }
    if (
      args.selectionType !== undefined
      && args.selectionType !== 'text'
      && args.selectionType !== 'cursor_before'
      && args.selectionType !== 'cursor_after'
    ) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'selection_type must be text, cursor_before or cursor_after')
    }
    const state = this.state(call.sessionId)
    const { windowId, app } = this.requireActiveTarget(state)
    await this.ensureUiaActions(call)
    const snapshotId = this.requireSnapshot(state)
    const params: Record<string, unknown> = {
      windowId,
      snapshotId,
      elementId: args.elementId,
      text: args.text,
    }
    if (args.prefix !== undefined) params.prefix = args.prefix
    if (args.suffix !== undefined) params.suffix = args.suffix
    if (args.selectionType !== undefined) params.selectionType = args.selectionType
    const lease = await this.authorizeActive(call, app, state)
    return this.dispatchForState<Record<string, unknown>>(
      state,
      call.sessionId,
      lease,
      call.signal,
      'selectText',
      params,
    )
  }

  heldInputs(sessionId: string): string[] {
    return this.sessions.get(sessionId)?.heldInputs.slice() ?? []
  }

  /** Release keys/buttons this session still holds (revocation, eviction, dispose). */
  releaseHeldInputs(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state) state.heldInputs = []
    const client = this.client
    if (!client) return
    void client.call('releaseHeld', { owner: sessionId }).catch(() => undefined)
  }

  private trackHeld(state: SessionState, result: unknown): void {
    if (!result || typeof result !== 'object') return
    const held = (result as { held?: unknown }).held
    if (!Array.isArray(held)) return
    state.heldInputs = held.filter((item): item is string => typeof item === 'string')
  }

  private async ensureInputExtras(
    call: CuaCall,
    feature: keyof CuaHelperInputExtras,
  ): Promise<void> {
    const client = this.requireClient()
    if (client.info === null) {
      await client.call('ping', {}, { signal: call.signal })
    }
    if (client.info?.capabilities.inputExtras?.[feature] !== true) {
      throw new CuaHelperError('UNSUPPORTED', `This helper does not support ${feature}; update the helper`)
    }
  }

  private async ensureUiaActions(call: CuaCall): Promise<void> {
    const client = this.requireClient()
    if (client.info === null) {
      await client.call('ping', {}, { signal: call.signal })
    }
    if (client.info?.capabilities.uiaExtras?.actions !== true) {
      throw new CuaHelperError('UNSUPPORTED', 'This helper does not support UIA actions; update the helper')
    }
  }

  overlaySupported(): boolean {
    return this.client?.info?.capabilities.overlay?.supported === true
  }

  private overlayFeedbackEnabled(): boolean {
    return this.overlayFeedback && this.overlaySupported()
  }

  /** Draw transient annotations over the screen. Coordinates are in the
   *  referenced capture's pixel space (same convention as click x/y). */
  async annotate(call: CuaCall, args: AnnotateArgs): Promise<AnnotateResult> {
    const client = this.requireClient()
    if (!this.overlaySupported()) {
      throw new CuaHelperError('OVERLAY_UNSUPPORTED', 'The helper does not support screen overlays; update the helper')
    }
    const items = normalizeAnnotateItems(args.items)
    let ttlMs = ANNOTATE_DEFAULT_TTL_MS
    if (args.ttlMs !== undefined) {
      ttlMs = requireInteger(args.ttlMs, 'ttlMs')
      if (ttlMs < ANNOTATE_MIN_TTL_MS || ttlMs > ANNOTATE_MAX_TTL_MS) {
        throw new CuaHelperError('INVALID_ARGUMENT', `ttlMs must be between ${ANNOTATE_MIN_TTL_MS} and ${ANNOTATE_MAX_TTL_MS}`)
      }
    }
    const state = this.state(call.sessionId)
    this.pruneCaptures(state)
    const captureId = typeof args.captureId === 'string' && args.captureId.length > 0 ? args.captureId : state.captureId
    if (!captureId) {
      throw new CuaHelperError('OBSERVATION_REQUIRED', 'Call cua_screenshot for the active window before cua_annotate.')
    }
    const capture = state.captures.get(captureId)
    if (!capture || capture.windowId !== state.windowId) {
      throw new CuaHelperError('STALE_SNAPSHOT', 'The capture is unknown, expired, or belongs to another window; take a new screenshot.')
    }
    const bounds = capture.bounds
    if (!bounds) {
      throw new CuaHelperError('STALE_SNAPSHOT', 'The capture has no screen bounds; take a new screenshot.')
    }
    const scale = capture.scale > 0 ? capture.scale : 1
    const maxLocalX = Math.max(0, capture.windowWidth - 1)
    const maxLocalY = Math.max(0, capture.windowHeight - 1)
    const toScreenX = (value: number): number => bounds.x + Math.min(maxLocalX, Math.max(0, Math.floor(value / scale)))
    const toScreenY = (value: number): number => bounds.y + Math.min(maxLocalY, Math.max(0, Math.floor(value / scale)))
    const toSize = (value: number): number => Math.max(1, Math.round(value / scale))
    const elements = items.map((item) => {
      if (item.kind === 'rect' || item.kind === 'ellipse') {
        return {
          kind: item.kind,
          x: toScreenX(item.x),
          y: toScreenY(item.y),
          width: toSize(item.width),
          height: toSize(item.height),
          ...(item.color ? { color: item.color } : {}),
          ...(item.strokeWidth !== undefined ? { strokeWidth: item.strokeWidth } : {}),
          ...(item.fill !== undefined ? { fill: item.fill } : {}),
        }
      }
      if (item.kind === 'line' || item.kind === 'arrow') {
        return {
          kind: item.kind,
          x1: toScreenX(item.x1),
          y1: toScreenY(item.y1),
          x2: toScreenX(item.x2),
          y2: toScreenY(item.y2),
          ...(item.color ? { color: item.color } : {}),
          ...(item.strokeWidth !== undefined ? { strokeWidth: item.strokeWidth } : {}),
        }
      }
      return {
        kind: 'text',
        x: toScreenX(item.x),
        y: toScreenY(item.y),
        text: item.text,
        ...(item.color ? { color: item.color } : {}),
        ...(item.fontSize !== undefined ? { fontSize: item.fontSize } : {}),
      }
    })
    const result = await client.call<{ ids?: unknown; expiresAt?: unknown }>(
      'overlayShow',
      { elements, ttlMs },
      { signal: call.signal },
    )
    if (!Array.isArray(result?.ids) || typeof result?.expiresAt !== 'number' || !Number.isFinite(result.expiresAt)) {
      throw new CuaHelperError('PROTOCOL_ERROR', 'Helper overlayShow response is missing ids or expiresAt')
    }
    const ids = result.ids.filter((id): id is string => typeof id === 'string')
    const expiresAt = result.expiresAt
    const now = this.now()
    const tracked = state.overlay ?? new Map<string, number>()
    for (const [id, expiry] of tracked) {
      if (expiry <= now) tracked.delete(id)
    }
    for (const id of ids) tracked.set(id, expiresAt)
    state.overlay = tracked
    this.scheduleOverlayExpiry(call.sessionId, state)
    this.schedulePanelState(call.sessionId)
    return { ids, expiresAt }
  }

  /** Clear this session's annotations (all tracked ids when `ids` is omitted
   *  or empty; ids not owned by this session are ignored). */
  async clearOverlay(sessionId: string, ids?: unknown): Promise<number> {
    const state = this.state(sessionId)
    const tracked = state.overlay
    if (!tracked || tracked.size === 0) return 0
    let wanted: string[]
    if (ids === undefined) {
      wanted = Array.from(tracked.keys())
    } else {
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'ids must be an array of overlay element ids')
      }
      wanted = ids.length === 0 ? Array.from(tracked.keys()) : (ids as string[]).filter((id) => tracked.has(id))
      if (wanted.length === 0) return 0
    }
    const client = this.client
    if (!client || !this.overlaySupported()) {
      state.overlay = null
      this.clearOverlayExpiry(sessionId)
      return 0
    }
    const result = await client.call<{ cleared?: unknown }>('overlayClear', { ids: wanted })
    if (typeof result?.cleared !== 'number' || !Number.isFinite(result.cleared)) {
      throw new CuaHelperError('PROTOCOL_ERROR', 'Helper overlayClear response is missing cleared')
    }
    for (const id of wanted) tracked.delete(id)
    if (tracked.size === 0) state.overlay = null
    this.scheduleOverlayExpiry(sessionId, state)
    this.schedulePanelState(sessionId)
    return result.cleared
  }

  private overlayView(state: SessionState): PanelOverlayView {
    const supported = this.overlaySupported()
    const now = this.now()
    const count = state.overlay ? Array.from(state.overlay.values()).filter((expiry) => expiry > now).length : 0
    return { supported, active: supported && count > 0, count }
  }

  private clearOverlayExpiry(sessionId: string): void {
    const timer = this.overlayExpiryTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.overlayExpiryTimers.delete(sessionId)
  }

  // Republishes panel state when the earliest tracked annotation expires so
  // the Clear annotations button hides without waiting for the next poll.
  private scheduleOverlayExpiry(sessionId: string, state: SessionState): void {
    this.clearOverlayExpiry(sessionId)
    if (!state.overlay || state.overlay.size === 0) return
    const now = this.now()
    let earliest = Infinity
    for (const expiry of state.overlay.values()) {
      if (expiry > now && expiry < earliest) earliest = expiry
    }
    if (!Number.isFinite(earliest)) return
    const timer = setTimeout(() => {
      this.overlayExpiryTimers.delete(sessionId)
      const current = this.sessions.get(sessionId)
      if (!current) return
      this.schedulePanelState(sessionId)
      this.scheduleOverlayExpiry(sessionId, current)
    }, Math.max(0, earliest - now) + 5)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.overlayExpiryTimers.set(sessionId, timer)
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
    const streamCapability = info?.capabilities.stream
    diagnostics.push(entry('preview', info ? 'ready' : 'unknown', undefined, streamCapability?.supported
      ? `Thumbnails + live screen stream (WGC, up to ${streamCapability.maxFps} fps)`
      : 'Thumbnails via screenshot preview'))
    const overlayCapability = info?.capabilities.overlay
    if (!info) {
      diagnostics.push(entry('overlay', 'unknown'))
    } else if (!overlayCapability || !overlayCapability.supported) {
      diagnostics.push(entry('overlay', 'unavailable', 'OVERLAY_UNSUPPORTED', 'Screen overlays are not supported by this helper'))
    } else if (!overlayCapability.captureExcluded) {
      diagnostics.push(entry('overlay', 'ready', undefined, `Annotations + agent feedback (up to ${overlayCapability.maxElements} elements; capture exclusion unavailable)`))
    } else {
      diagnostics.push(entry('overlay', 'ready', undefined, `Annotations + agent feedback (up to ${overlayCapability.maxElements} elements, excluded from captures)`))
    }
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
            ...(info.capabilities.stream ? { stream: info.capabilities.stream } : {}),
            ...(info.capabilities.overlay ? { overlay: info.capabilities.overlay } : {}),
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
      stream: state.stream ? screenStreamView(state.stream) : null,
      overlay: this.overlayView(state),
      heldInputs: state.heldInputs.slice(),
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
      runStartedAt: 0,
      runToken: 0,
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

  async startStream(sessionId: string, input: StartStreamArgs = {}): Promise<ScreenStreamView> {
    const targetValue = input.target === undefined ? 'desktop' : input.target
    if (targetValue !== 'desktop' && targetValue !== 'monitor') {
      throw new CuaHelperError('INVALID_ARGUMENT', 'target must be "desktop" or "monitor"')
    }
    const target: ScreenStreamTarget = targetValue
    let monitorId: string | undefined
    if (target === 'monitor') {
      if (typeof input.monitorId !== 'string' || input.monitorId.trim().length === 0) {
        throw new CuaHelperError('INVALID_ARGUMENT', 'monitorId is required when target is "monitor"')
      }
      monitorId = input.monitorId.trim()
    }
    let fps = STREAM_DEFAULT_FPS
    if (input.fps !== undefined) {
      if (
        typeof input.fps !== 'number'
        || !Number.isInteger(input.fps)
        || input.fps < STREAM_MIN_FPS
        || input.fps > STREAM_MAX_FPS
      ) {
        throw new CuaHelperError('INVALID_ARGUMENT', `fps must be an integer between ${STREAM_MIN_FPS} and ${STREAM_MAX_FPS}`)
      }
      fps = input.fps
    }
    const state = this.state(sessionId)
    if (typeof this.publishPanelMedia !== 'function') {
      const error = new CuaHelperError('STREAM_UNAVAILABLE', 'This host does not support live panel streams.')
      this.recordPreviewError(streamErrorInfo(error))
      this.schedulePanelState(sessionId)
      throw error
    }
    const client = this.client
    if (!client || client.info?.capabilities.stream?.supported !== true) {
      const error = new CuaHelperError('STREAM_UNSUPPORTED', 'Live screen streaming is not supported on this host.')
      this.recordPreviewError(streamErrorInfo(error))
      this.schedulePanelState(sessionId)
      throw error
    }
    if (state.stream) await this.stopStreamInternal(sessionId, 'replaced', { helperStop: true })
    const params: Record<string, unknown> = {
      target,
      fps,
      maxSide: STREAM_MAX_SIDE,
      quality: STREAM_QUALITY,
      maxFrameBytes: STREAM_MAX_FRAME_BYTES,
    }
    if (monitorId) params.monitorId = monitorId
    let result: RawStreamStartResult
    try {
      // User-initiated panel action: no application lease is involved.
      result = await client.call<RawStreamStartResult>('streamStart', params)
    } catch (error) {
      this.recordPreviewError(streamErrorInfo(error))
      this.schedulePanelState(sessionId)
      throw error
    }
    if (!result || typeof result !== 'object' || typeof result.streamId !== 'string' || result.streamId.length === 0) {
      const error = new CuaHelperError('PROTOCOL_ERROR', 'Helper streamStart did not return a stream id.')
      this.recordPreviewError(streamErrorInfo(error))
      this.schedulePanelState(sessionId)
      throw error
    }
    const now = this.now()
    const resultTarget: ScreenStreamTarget = result.target === 'monitor' || result.target === 'desktop'
      ? result.target
      : target
    const resultMonitorId = typeof result.monitorId === 'string' && result.monitorId.length > 0
      ? result.monitorId
      : resultTarget === 'monitor'
        ? monitorId
        : undefined
    const resultFps = typeof result.fps === 'number' && Number.isFinite(result.fps) && result.fps > 0
      ? Math.trunc(result.fps)
      : fps
    const width = typeof result.width === 'number' && Number.isFinite(result.width) && result.width > 0
      ? Math.trunc(result.width)
      : 0
    const height = typeof result.height === 'number' && Number.isFinite(result.height) && result.height > 0
      ? Math.trunc(result.height)
      : 0
    const stream: SessionStreamInternal = {
      streamId: result.streamId,
      target: resultTarget,
      ...(resultMonitorId ? { monitorId: resultMonitorId } : {}),
      fps: resultFps,
      width,
      height,
      seq: 0,
      state: 'active',
      startedAt: now,
      expiresAt: now + STREAM_MAX_TTL_MS,
      lastWatchedAt: now,
      pulling: false,
    }
    this.state(sessionId).stream = stream
    this.schedulePanelState(sessionId)
    this.scheduleStreamPull(sessionId, stream, true)
    return screenStreamView(stream)
  }

  async stopStream(sessionId: string, reason = 'user'): Promise<ScreenStreamView | null> {
    const state = this.state(sessionId)
    const stream = state.stream
    if (!stream) return null
    if (!this.isStreamActive(stream)) {
      this.clearStreamTimer(stream)
      return screenStreamView(stream)
    }
    await this.stopStreamInternal(sessionId, reason, { helperStop: true })
    const after = this.sessions.get(sessionId)?.stream ?? stream
    return screenStreamView(after)
  }

  private isStreamActive(stream: SessionStreamInternal): boolean {
    return stream.state === 'starting' || stream.state === 'active'
  }

  private clearStreamTimer(stream: SessionStreamInternal): void {
    if (stream.timer) {
      clearTimeout(stream.timer)
      stream.timer = undefined
    }
  }

  private recordPreviewError(info: { code: string; message: string }): void {
    this.lastErrors.set('preview', { code: info.code, message: info.message, at: this.now() })
  }

  private async stopStreamInternal(
    sessionId: string,
    reason: string,
    options: {
      helperStop?: boolean
      state?: 'stopped' | 'error'
      lastError?: { code: string; message: string } | null
      previewError?: { code: string; message: string } | null
    } = {},
  ): Promise<void> {
    const state = this.sessions.get(sessionId)
    const stream = state?.stream
    if (!state || !stream || !this.isStreamActive(stream)) return
    this.clearStreamTimer(stream)
    stream.state = options.state ?? 'stopped'
    stream.reason = reason
    if (options.lastError !== undefined) stream.lastError = options.lastError
    if (options.previewError) this.recordPreviewError(options.previewError)
    if (options.helperStop) {
      const client = this.client
      if (client) await client.call('streamStop', { streamId: stream.streamId }).catch(() => undefined)
    }
    this.schedulePanelState(sessionId)
  }

  private scheduleStreamPull(sessionId: string, stream: SessionStreamInternal, immediate = false): void {
    if (!this.isStreamActive(stream)) return
    this.clearStreamTimer(stream)
    const delay = immediate ? 0 : Math.max(STREAM_PULL_MIN_MS, Math.round(1000 / stream.fps))
    const timer = setTimeout(() => {
      stream.timer = undefined
      void this.pullStreamFrame(sessionId, stream.streamId)
    }, delay)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    stream.timer = timer
  }

  private async pullStreamFrame(sessionId: string, streamId: string): Promise<void> {
    const stream = this.sessions.get(sessionId)?.stream
    if (!stream || stream.streamId !== streamId) return
    if (!this.isStreamActive(stream)) {
      this.clearStreamTimer(stream)
      return
    }
    if (stream.pulling) {
      this.scheduleStreamPull(sessionId, stream)
      return
    }
    if (this.now() >= stream.expiresAt) {
      await this.stopStreamInternal(sessionId, 'expired', { helperStop: true })
      return
    }
    const client = this.client
    if (!client) {
      const info = { code: 'STREAM_UNAVAILABLE', message: 'The helper is no longer available.' }
      await this.stopStreamInternal(sessionId, 'error', {
        state: 'error',
        lastError: info,
        previewError: info,
      })
      return
    }
    stream.pulling = true
    try {
      const result = await client.call<RawStreamFrameResult>('streamFrame', {
        streamId: stream.streamId,
        sinceSeq: stream.seq,
      })
      const after = this.sessions.get(sessionId)?.stream
      if (!after || after !== stream || !this.isStreamActive(after)) return
      const rawState = typeof result?.state === 'string' ? result.state : undefined
      const resultError = parseStreamError(result?.error)
      const inactive = rawState === 'stopped' || rawState === 'error'
        || (result?.active === false && rawState !== 'starting' && rawState !== 'active')
      if (inactive) {
        const finalState: 'stopped' | 'error' = rawState === 'error'
          || (rawState !== 'stopped' && resultError !== null)
          ? 'error'
          : 'stopped'
        const reason = typeof result?.reason === 'string' && result.reason.length > 0
          ? result.reason
          : finalState === 'error' ? 'error' : 'stopped'
        const previewError = finalState === 'error' || resultError !== null
          ? (resultError ?? { code: reason, message: reason })
          : null
        await this.stopStreamInternal(sessionId, reason, {
          state: finalState,
          lastError: resultError,
          previewError,
          helperStop: true,
        })
        return
      }
      const hasData = typeof result?.data === 'string' && result.data.length > 0
      if (hasData) {
        const data = result?.data as string
        const bytes = new Uint8Array(Buffer.from(data, 'base64'))
        if (typeof result?.seq === 'number' && Number.isFinite(result.seq)) after.seq = result.seq
        else after.seq += 1
        if (typeof result?.width === 'number' && Number.isFinite(result.width)) after.width = result.width
        if (typeof result?.height === 'number' && Number.isFinite(result.height)) after.height = result.height
        const frame: PanelMediaFrame = {
          streamId: after.streamId,
          seq: after.seq,
          mimeType: 'image/jpeg',
          width: after.width,
          height: after.height,
          capturedAt: typeof result?.capturedAt === 'number' && Number.isFinite(result.capturedAt)
            ? result.capturedAt
            : this.now(),
          bytes,
        }
        const delivered = this.publishPanelMedia?.(sessionId, frame) ?? false
        const now = this.now()
        if (delivered) {
          after.lastWatchedAt = now
        } else if (now - after.lastWatchedAt >= STREAM_IDLE_STOP_MS) {
          await this.stopStreamInternal(sessionId, 'idle', { helperStop: true })
          return
        }
      } else if (this.now() - after.lastWatchedAt >= STREAM_IDLE_STOP_MS) {
        await this.stopStreamInternal(sessionId, 'idle', { helperStop: true })
        return
      }
    } catch (error) {
      const after = this.sessions.get(sessionId)?.stream
      if (!after || after !== stream || !this.isStreamActive(after)) return
      const info = streamErrorInfo(error)
      const reason = STREAM_RESTART_ERROR_CODES.has(info.code) ? 'helper_restarted' : 'error'
      await this.stopStreamInternal(sessionId, reason, {
        state: 'error',
        lastError: info,
        previewError: info,
      })
      return
    } finally {
      stream.pulling = false
    }
    const current = this.sessions.get(sessionId)?.stream
    if (current === stream && this.isStreamActive(stream)) {
      this.scheduleStreamPull(sessionId, stream)
    }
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
    if (!state || !rule || rule.state !== 'active') return
    if (rule.running) {
      if (this.now() - rule.runStartedAt < RULE_RUN_TIMEOUT_MS) return
      // The previous run outlived the deadline. Surface the stall now (the
      // retry below then clears it on success); the new run token disowns the
      // stalled run, so its late result is ignored.
      rule.lastError = 'RULE_TIMEOUT'
      rule.running = false
      this.schedulePanelState(sessionId)
    }
    if (this.now() >= rule.expiresAt) {
      this.stopRule(rule, 'expired')
      this.schedulePanelState(sessionId)
      return
    }
    rule.running = true
    rule.runStartedAt = this.now()
    const token = rule.runToken + 1
    rule.runToken = token
    const signal = new AbortController().signal
    // A run owns the rule only while it is the current token, the rule is
    // still active in this session's map, and it has not been disowned.
    const ownsRun = (): boolean =>
      rule.runToken === token
      && rule.state === 'active'
      && this.sessions.get(sessionId)?.rules.get(ruleId) === rule
    try {
      if (!this.client) return
      const listed = await this.listWindows(signal)
      if (!ownsRun()) return
      if (this.now() >= rule.expiresAt) {
        this.stopRule(rule, 'expired')
        return
      }
      const matched = applySelector(listed.windows as unknown as Array<Record<string, unknown>>, rule.selector) as unknown as RawWindow[]
      const call: CuaCall = {
        sessionId,
        signal,
        approve: async () => ({ outcome: 'unavailable', reason: 'Preview rules require an existing app authorization.' }),
      }
      for (const window of matched.slice(0, 5)) {
        if (window.minimized) continue
        if (!ownsRun() || this.now() >= rule.expiresAt) return
        try {
          await this.screenshot(call, { windowId: window.windowId, background: true })
          if (!ownsRun()) return
          rule.lastCaptureAt = this.now()
          rule.lastError = undefined
          break
        } catch (error) {
          if (!ownsRun()) return
          if (isAccessLost(error)) {
            this.stopRule(rule, 'stopped', 'revoked')
            break
          }
          rule.lastError = error instanceof CuaHelperError ? error.code : 'ERROR'
        }
      }
      if (ownsRun() && this.now() >= rule.expiresAt) this.stopRule(rule, 'expired')
    } catch (error) {
      if (ownsRun()) {
        rule.lastError = error instanceof CuaHelperError ? error.code : 'ERROR'
        if (isAccessLost(error)) this.stopRule(rule, 'stopped', 'revoked')
      }
    } finally {
      if (rule.runToken === token) rule.running = false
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
          if (evicted) {
            this.stopAllRules(evicted, 'evicted', true)
            this.stopStreamOnEvict(evicted)
            this.clearOverlayOnEvict(oldest, evicted)
            this.releaseHeldInputs(oldest)
          }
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
        stream: null,
        overlay: null,
        heldInputs: [],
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

  /** Helper respawn invalidates live streams without calling the dead helper. */
  private stopStreamForRestart(state: SessionState): void {
    const stream = state.stream
    if (!stream) return
    this.clearStreamTimer(stream)
    if (this.isStreamActive(stream)) {
      stream.state = 'stopped'
      stream.reason = 'helper_restarted'
    }
  }

  private stopStreamOnEvict(state: SessionState): void {
    const stream = state.stream
    if (!stream) return
    this.clearStreamTimer(stream)
    if (this.isStreamActive(stream)) {
      stream.state = 'stopped'
      stream.reason = 'evicted'
      const client = this.client
      if (client) void client.call('streamStop', { streamId: stream.streamId }).catch(() => undefined)
    }
  }

  private syncWindowCachePid(): void {
    const pid = this.client?.info?.pid ?? null
    if (pid !== this.windowCachePid) {
      this.windowApps.clear()
      this.windowCachePid = pid
      for (const [sessionId, state] of this.sessions) {
        this.stopAllRules(state, 'helper_restarted')
        this.stopStreamForRestart(state)
        // A restarted helper has no overlay windows left; drop stale ids.
        state.overlay = null
        this.clearOverlayExpiry(sessionId)
        this.resetTarget(state)
        this.schedulePanelState(sessionId)
      }
      this.lastErrors.clear()
    }
  }

  private clearOverlayOnEvict(sessionId: string, state: SessionState): void {
    const overlay = state.overlay
    state.overlay = null
    this.clearOverlayExpiry(sessionId)
    if (!overlay || overlay.size === 0) return
    const client = this.client
    if (!client || !this.overlaySupported()) return
    void client.call('overlayClear', { ids: Array.from(overlay.keys()) }).catch(() => undefined)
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
    options: { retryOnExit?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const client = this.requireClient()
    return this.permissions.runLease(lease, signal, (leaseSignal) =>
      client.call<T>(method, params, {
        signal: leaseSignal,
        ...(options.retryOnExit ? { retryOnExit: true } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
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
    options: { retryOnExit?: boolean; timeoutMs?: number } = {},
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
    relative = false,
  ): Record<string, unknown> | undefined {
    const hasElement = typeof elementId === 'string' && elementId.length > 0
    const hasX = typeof x === 'number'
    const hasY = typeof y === 'number'
    const hasCapture = typeof captureId === 'string' && captureId.length > 0
    if (hasElement && relative) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'relative is only valid for point targets, not element_id.')
    }
    if (hasElement && (hasX || hasY || hasCapture)) {
      throw new CuaHelperError('INVALID_ARGUMENT', 'Use either element_id or x/y, not both.')
    }
    if (hasElement) {
      return { snapshotId: this.requireSnapshot(state), elementId }
    }
    if (hasX || hasY || hasCapture) {
      if (!hasX || !hasY) throw new CuaHelperError('INVALID_ARGUMENT', 'Both x and y are required for a point target.')
      if (relative) {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 999 || y > 999) {
          throw new CuaHelperError('INVALID_ARGUMENT', 'relative x and y must be integers from 0 to 999.')
        }
      } else if (!Number.isFinite(x) || !Number.isFinite(y)) {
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
      return { captureId: capture.id, x, y, ...(relative ? { relative: true } : {}) }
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
  if (!environment) return null
  const hasMonitors = typeof environment.monitors === 'number' && Number.isFinite(environment.monitors)
  const displays = Array.isArray(environment.displays) ? environment.displays : undefined
  if (!hasMonitors && !displays) return null
  return {
    monitors: hasMonitors ? environment.monitors as number : displays?.length ?? 0,
    primaryDpi: typeof environment.primaryDpi === 'number' && Number.isFinite(environment.primaryDpi)
      ? environment.primaryDpi
      : 0,
    mixedDpi: environment.mixedDpi === true,
    monitorScales: Array.isArray(environment.monitorScales)
      ? environment.monitorScales.filter((value) => typeof value === 'number' && Number.isFinite(value))
      : [],
    ...(displays ? { displays } : {}),
  }
}

function capabilityForError(error: unknown): CapabilityDiagnostic['id'] | null {
  if (!(error instanceof CuaHelperError)) return null
  const code = error.code
  // Expected runtime state changes, not capability failures.
  if (code === 'DISPLAY_CHANGED' || code === 'OWNED_MODAL_OPEN' || code === 'WINDOW_CHANGED') return null
  if (code.startsWith('STREAM_')) return 'preview'
  if (code.startsWith('OVERLAY_')) return 'overlay'
  if (code.startsWith('HELPER_') || code === 'UNSUPPORTED' || code === 'PROTOCOL_ERROR' || code === 'PROTOCOL_MISMATCH') return 'helper'
  if (code === 'NO_INTERACTIVE_DESKTOP') return 'desktop'
  if (code.startsWith('SCREENSHOT_') || code === 'WINDOW_MINIMIZED') return 'capture'
  if (code.startsWith('UIA_') || code.startsWith('ELEMENT_') || code === 'STALE_SNAPSHOT') return 'uia'
  if (code === 'INPUT_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'ACTIVATION_FAILED' || code === 'LAUNCH_FAILED') return 'input'
  return null
}
