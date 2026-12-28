// Transport for the Windows CUA helper process: framed JSON over stdio,
// a single-flight queue, cancellation, timeouts, and crash safe restarts.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { MonitorInfo, PanelOverlayCapabilities, PanelStreamCapabilities } from './rpc-types.js'

export const PROTOCOL_VERSION = 1
export const FRAME_HEADER_BYTES = 4
export const MAX_REQUEST_BYTES = 1024 * 1024
export const MIN_RESPONSE_BYTES = 64 * 1024
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_SCREENSHOT_BYTES = 4_718_592
export const DEFAULT_MAX_IMAGE_SIDE = 2000

export const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['ping', 'listWindows', 'observe', 'screenshot', 'appIcon'])
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export const DEFAULT_HELPER_TIMEOUTS: Readonly<Record<string, number>> = {
  hello: 5_000,
  ping: 3_000,
  listWindows: 10_000,
  appIcon: 5_000,
  observe: 15_000,
  screenshot: 10_000,
  activateWindow: 5_000,
  launchApp: 10_000,
  click: 5_000,
  drag: 10_000,
  scroll: 5_000,
  typeText: 15_000,
  pressKey: 5_000,
  invokeElement: 10_000,
  setValue: 10_000,
  showWindow: 3_000,
  mouseMove: 3_000,
  toggleMouse: 2_000,
  sendKeyEvent: 2_000,
  releaseHeld: 2_000,
  listActions: 3_000,
  performAction: 10_000,
  selectText: 10_000,
  streamStart: 5_000,
  streamFrame: 3_000,
  streamStop: 2_000,
  overlayShow: 3_000,
  overlayClear: 2_000,
  shutdown: 2_000,
}

export class CuaHelperError extends Error {
  readonly code: string
  readonly details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'CuaHelperError'
    this.code = code
    this.details = details
  }
}

export interface CuaHelperInputExtras {
  mouseMove: boolean
  toggleMouse: boolean
  keyEvent: boolean
  holdMs: boolean
  relative: boolean
  show: boolean
}

export interface CuaHelperUiaExtras {
  diff: boolean
  actions: boolean
}

export interface CuaHelperCapabilities {
  interactiveDesktop: boolean
  uia: boolean
  capture: string
  input: string
  windowMetadata?: boolean
  captureBackends?: { wgc?: boolean; printWindow?: boolean }
  uiaPatterns?: string[]
  inputForegroundOnly?: boolean
  metadata?: { aumid?: boolean; packageFamily?: boolean; ownerWindow?: boolean }
  /** Windows DPI awareness mode, e.g. "perMonitorV2". */
  dpiAwareness?: string
  /** Input modes the helper supports, e.g. ["unicode"]. */
  inputModes?: string[]
  /** Live screen-stream capability when the helper supports it (additive). */
  stream?: PanelStreamCapabilities
  /** Screen-overlay capability when the helper supports it (additive). */
  overlay?: PanelOverlayCapabilities
  /** Input primitives added in helper 0.7.0 (additive). */
  inputExtras?: CuaHelperInputExtras
  /** UIA depth added in helper 0.7.0 (additive). */
  uiaExtras?: CuaHelperUiaExtras
}

export interface CuaHelperEnvironment {
  sessionId?: number
  integrity?: string
  elevated?: boolean
  interactiveDesktop?: boolean
  monitors?: number
  primaryDpi?: number
  mixedDpi?: boolean
  monitorScales?: number[]
  /** Per-monitor descriptors for stream targeting (additive). */
  displays?: MonitorInfo[]
}

export interface CuaHelperLimits {
  maxRequestBytes: number
  maxResponseBytes: number
  maxScreenshotBytes: number
  maxImageSide: number
}

export interface CuaHelperHelloResult {
  protocol: number
  name: string
  helperVersion: string
  pid: number
  arch: string
  osBuild: number
  capabilities: CuaHelperCapabilities
  environment?: CuaHelperEnvironment
  limits: CuaHelperLimits
}

export interface CuaHelperCallOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Retry once after the helper process exits (read-only methods only). */
  retryOnExit?: boolean
}

export interface CuaHelperClientOptions {
  executablePath: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  platform?: NodeJS.Platform
  timeouts?: Partial<Record<string, number>>
  maxResponseBytes?: number
  maxScreenshotBytes?: number
  maxImageSide?: number
  cancelGraceMs?: number
  shutdownGraceMs?: number
  parentPid?: number
  onDiagnostic?: (line: string) => void
}

interface PendingCall {
  resolve(value: unknown): void
  reject(error: CuaHelperError): void
}

function toHelperError(value: unknown, fallbackCode: string, fallbackMessage: string): CuaHelperError {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const code = typeof record.code === 'string' && record.code.length > 0 ? record.code : fallbackCode
    const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : fallbackMessage
    // Additive error details: preserve structured context such as
    // `popupWindowId` for OWNED_MODAL_OPEN when the helper sends it.
    return new CuaHelperError(code, message, record.details)
  }
  return new CuaHelperError(fallbackCode, fallbackMessage)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function requireRecordField(record: Record<string, unknown>, key: string, what: string): Record<string, unknown> {
  const value = asRecord(record[key])
  if (!value) throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello response has an invalid ${what}`)
  return value
}

function requireNumberField(record: Record<string, unknown>, key: string, what: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello response has an invalid ${what}`)
  }
  return value
}

function requirePositiveNumberField(record: Record<string, unknown>, key: string, what: string): number {
  const value = requireNumberField(record, key, what)
  if (value <= 0) throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello response has an invalid ${what}`)
  return value
}

function requireStringField(record: Record<string, unknown>, key: string, what: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello response has an invalid ${what}`)
  }
  return value
}

function requireBooleanField(record: Record<string, unknown>, key: string, what: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello response has an invalid ${what}`)
  return value
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** Parse the additive stream capability; malformed or unsupported shapes are
 *  tolerated so older helpers keep working. */
function parseStreamCapabilities(value: unknown): PanelStreamCapabilities | undefined {
  const record = asRecord(value)
  if (!record || typeof record.supported !== 'boolean') return undefined
  return {
    supported: record.supported,
    maxFps: finiteNonNegative(record.maxFps),
    maxSide: finiteNonNegative(record.maxSide),
    maxFrameBytes: finiteNonNegative(record.maxFrameBytes),
    formats: stringList(record.formats),
    targets: stringList(record.targets),
  }
}

/** Parse the additive overlay capability; malformed shapes are tolerated so
 *  older helpers keep working without overlays. */
function parseOverlayCapabilities(value: unknown): PanelOverlayCapabilities | undefined {
  const record = asRecord(value)
  if (!record || typeof record.supported !== 'boolean') return undefined
  return {
    supported: record.supported,
    kinds: stringList(record.kinds),
    maxElements: finiteNonNegative(record.maxElements),
    maxTextLength: finiteNonNegative(record.maxTextLength),
    maxTtlMs: finiteNonNegative(record.maxTtlMs),
    captureExcluded: record.captureExcluded === true,
  }
}

/** Parse the additive input-extras capability (helper 0.7.0). */
function parseInputExtras(value: unknown): CuaHelperInputExtras | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const keys = ['mouseMove', 'toggleMouse', 'keyEvent', 'holdMs', 'relative', 'show'] as const
  if (!keys.some((key) => typeof record[key] === 'boolean')) return undefined
  return {
    mouseMove: record.mouseMove === true,
    toggleMouse: record.toggleMouse === true,
    keyEvent: record.keyEvent === true,
    holdMs: record.holdMs === true,
    relative: record.relative === true,
    show: record.show === true,
  }
}

/** Parse the additive UIA-extras capability (helper 0.7.0). */
function parseUiaExtras(value: unknown): CuaHelperUiaExtras | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  if (typeof record.diff !== 'boolean' && typeof record.actions !== 'boolean') return undefined
  return { diff: record.diff === true, actions: record.actions === true }
}

function parseMonitorInfo(value: unknown): MonitorInfo | null {
  const record = asRecord(value)
  if (!record) return null
  if (typeof record.id !== 'string' || record.id.length === 0) return null
  if (typeof record.deviceName !== 'string') return null
  const bounds = asRecord(record.bounds)
  if (!bounds) return null
  const x = bounds.x
  const y = bounds.y
  const width = bounds.width
  const height = bounds.height
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width)
    || typeof height !== 'number' || !Number.isFinite(height)
  ) return null
  if (typeof record.dpi !== 'number' || !Number.isFinite(record.dpi)) return null
  if (typeof record.scale !== 'number' || !Number.isFinite(record.scale) || record.scale <= 0) return null
  if (typeof record.primary !== 'boolean') return null
  return {
    id: record.id,
    deviceName: record.deviceName,
    bounds: { x, y, width, height },
    dpi: record.dpi,
    scale: record.scale,
    primary: record.primary,
  }
}

export function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  if (payload.length === 0) throw new CuaHelperError('INVALID_REQUEST', 'Cannot encode an empty frame')
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
  header.writeUInt32LE(payload.length, 0)
  return Buffer.concat([header, payload], FRAME_HEADER_BYTES + payload.length)
}

/** Incremental decoder for length-prefixed UTF-8 JSON frames. */
export class FrameDecoder {
  private readonly chunks: Buffer[] = []
  private buffered = 0

  constructor(private readonly maxFrameBytes: number) {}

  push(chunk: Buffer): unknown[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk)
      this.buffered += chunk.length
    }
    const frames: unknown[] = []
    for (;;) {
      if (this.buffered < FRAME_HEADER_BYTES) break
      const header = this.peek(FRAME_HEADER_BYTES)
      const length = header.readUInt32LE(0)
      if (length === 0) throw new CuaHelperError('PROTOCOL_ERROR', 'Helper sent an empty frame')
      if (length > this.maxFrameBytes) {
        throw new CuaHelperError(
          'FRAME_TOO_LARGE',
          `Helper frame of ${length} bytes exceeds the ${this.maxFrameBytes}-byte limit`,
        )
      }
      if (this.buffered < FRAME_HEADER_BYTES + length) break
      const frame = this.take(FRAME_HEADER_BYTES + length)
      const payload = frame.subarray(FRAME_HEADER_BYTES)
      let text: string
      try {
        text = utf8Decoder.decode(payload)
      } catch {
        throw new CuaHelperError('PROTOCOL_ERROR', 'Helper sent invalid UTF-8')
      }
      try {
        frames.push(JSON.parse(text))
      } catch {
        throw new CuaHelperError('PROTOCOL_ERROR', 'Helper sent invalid JSON')
      }
    }
    return frames
  }

  private peek(count: number): Buffer {
    const first = this.chunks[0]
    if (first.length >= count) return first
    const head = Buffer.allocUnsafe(count)
    let offset = 0
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, count - offset)
      chunk.copy(head, offset, 0, take)
      offset += take
      if (offset === count) break
    }
    return head
  }

  private take(count: number): Buffer {
    const first = this.chunks[0]
    if (first.length === count) {
      this.chunks.shift()
      this.buffered -= count
      return first
    }
    if (first.length > count) {
      const out = first.subarray(0, count)
      this.chunks[0] = first.subarray(count)
      this.buffered -= count
      return out
    }
    const out = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const chunk = this.chunks[0]
      const take = Math.min(chunk.length, count - offset)
      chunk.copy(out, offset, 0, take)
      offset += take
      if (take === chunk.length) this.chunks.shift()
      else this.chunks[0] = chunk.subarray(take)
    }
    this.buffered -= count
    return out
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}

export class CuaHelperClient {
  private readonly executablePath: string
  private readonly args: string[]
  private readonly env: NodeJS.ProcessEnv
  private readonly cwd: string | undefined
  private readonly platform: NodeJS.Platform
  private readonly timeouts: Record<string, number>
  private readonly maxResponseBytes: number
  private readonly maxScreenshotBytes: number
  private readonly maxImageSide: number
  private readonly cancelGraceMs: number
  private readonly shutdownGraceMs: number
  private readonly parentPid: number
  private readonly onDiagnostic: ((line: string) => void) | undefined

  private child: ChildProcessWithoutNullStreams | null = null
  private decoder: FrameDecoder | null = null
  private helperInfo: CuaHelperHelloResult | null = null
  private starting: Promise<CuaHelperHelloResult> | null = null
  private readonly pending = new Map<number, PendingCall>()
  private nextId = 1
  private queueTail: Promise<void> = Promise.resolve()
  private disposed = false
  private shutdownPromise: Promise<void> | null = null
  private stderrRemainder = ''

  constructor(options: CuaHelperClientOptions) {
    this.executablePath = options.executablePath
    this.args = options.args ?? []
    this.env = options.env ?? process.env
    this.cwd = options.cwd
    this.platform = options.platform ?? process.platform
    const timeouts: Record<string, number> = { ...DEFAULT_HELPER_TIMEOUTS }
    for (const [method, value] of Object.entries(options.timeouts ?? {})) {
      if (typeof value === 'number') timeouts[method] = value
    }
    this.timeouts = timeouts
    const requestedResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
    this.maxResponseBytes = Number.isFinite(requestedResponseBytes)
      ? Math.min(DEFAULT_MAX_RESPONSE_BYTES, Math.max(MIN_RESPONSE_BYTES, Math.trunc(requestedResponseBytes)))
      : DEFAULT_MAX_RESPONSE_BYTES
    this.maxScreenshotBytes = options.maxScreenshotBytes ?? DEFAULT_MAX_SCREENSHOT_BYTES
    this.maxImageSide = options.maxImageSide ?? DEFAULT_MAX_IMAGE_SIDE
    this.cancelGraceMs = options.cancelGraceMs ?? 1_000
    this.shutdownGraceMs = options.shutdownGraceMs ?? 1_500
    this.parentPid = options.parentPid ?? process.pid
    this.onDiagnostic = options.onDiagnostic
  }

  get info(): CuaHelperHelloResult | null {
    return this.helperInfo
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null
  }

  get platformSupported(): boolean {
    return this.platform === 'win32'
  }

  async start(): Promise<CuaHelperHelloResult> {
    if (this.disposed) throw new CuaHelperError('HELPER_DISPOSED', 'The CUA helper client has been disposed')
    return this.ensureStarted()
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: CuaHelperCallOptions = {},
  ): Promise<T> {
    if (this.disposed) throw new CuaHelperError('HELPER_DISPOSED', 'The CUA helper client has been disposed')
    if (options.signal?.aborted) throw new CuaHelperError('CANCELLED', 'Request cancelled')
    if (options.retryOnExit && !READ_ONLY_METHODS.has(method)) {
      throw new CuaHelperError('INVALID_ARGUMENT', `retryOnExit is only valid for read-only methods (got ${method})`)
    }
    const attempts = options.retryOnExit ? 2 : 1
    const run = async (): Promise<T> => {
      let lastError: unknown
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          return await this.runOnce<T>(method, params, options)
        } catch (error) {
          lastError = error
          if (attempt + 1 < attempts && error instanceof CuaHelperError && error.code === 'HELPER_EXITED') continue
          throw error
        }
      }
      throw lastError instanceof Error ? lastError : new CuaHelperError('HELPER_EXITED', 'Helper exited')
    }
    return this.enqueue(run, options.signal)
  }

  async dispose(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.disposed = true
    const child = this.child
    if (!child || child.exitCode !== null) return
    this.shutdownPromise = (async () => {
      const timeoutMs = this.timeouts.shutdown ?? 2_000
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          this.sendRequest('shutdown', {}, timeoutMs).catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs)
          }),
        ])
      } catch {
        // The helper may already be gone; the kill below is the backstop.
      } finally {
        if (timer) clearTimeout(timer)
      }
      const exited = await waitForExit(child, this.shutdownGraceMs)
      if (!exited) {
        try { child.stdin.destroy() } catch { /* ignore */ }
        try { child.kill() } catch { /* ignore */ }
        await waitForExit(child, 500)
      }
    })()
    return this.shutdownPromise
  }

  private timeoutFor(method: string): number {
    return this.timeouts[method] ?? 10_000
  }

  private enqueue<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new CuaHelperError('CANCELLED', 'Request cancelled'))
    const slot = this.queueTail.then(() => {
      if (this.disposed) throw new CuaHelperError('HELPER_DISPOSED', 'The CUA helper client has been disposed')
      if (signal?.aborted) throw new CuaHelperError('CANCELLED', 'Request cancelled')
      return task()
    })
    this.queueTail = slot.then(() => undefined, () => undefined)
    if (!signal) return slot
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        reject(new CuaHelperError('CANCELLED', 'Request cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      slot.then(
        (value) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private async runOnce<T>(method: string, params: Record<string, unknown>, options: CuaHelperCallOptions): Promise<T> {
    const signal = options.signal
    await this.ensureStarted(signal)
    if (signal?.aborted) throw new CuaHelperError('CANCELLED', 'Request cancelled')
    return this.sendRequest<T>(method, params, options.timeoutMs ?? this.timeoutFor(method), signal)
  }

  private ensureStarted(signal?: AbortSignal): Promise<CuaHelperHelloResult> {
    if (this.helperInfo && this.child && this.child.exitCode === null) return Promise.resolve(this.helperInfo)
    if (this.starting) return this.starting
    const startPromise = this.startInternal(signal).finally(() => {
      if (this.starting === startPromise) this.starting = null
    })
    this.starting = startPromise
    return startPromise
  }

  private async startInternal(signal?: AbortSignal): Promise<CuaHelperHelloResult> {
    if (this.disposed) throw new CuaHelperError('HELPER_DISPOSED', 'The CUA helper client has been disposed')
    if (!this.platformSupported) {
      throw new CuaHelperError('UNSUPPORTED', 'The Windows CUA helper can only run on Windows')
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.executablePath, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: this.env,
        cwd: this.cwd,
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new CuaHelperError('HELPER_SPAWN_FAILED', `Failed to start helper: ${message}`)
    }
    this.child = child
    this.decoder = new FrameDecoder(this.maxResponseBytes)
    this.helperInfo = null
    this.stderrRemainder = ''
    this.attachChild(child)
    try {
      const raw = await this.sendRequest<unknown>(
        'hello',
        {
          protocol: PROTOCOL_VERSION,
          parentPid: this.parentPid,
          maxResponseBytes: this.maxResponseBytes,
          maxScreenshotBytes: this.maxScreenshotBytes,
          maxImageSide: this.maxImageSide,
        },
        this.timeoutFor('hello'),
        signal,
      )
      const info = this.parseHello(raw, child.pid)
      this.helperInfo = info
      return info
    } catch (error) {
      const code = error instanceof CuaHelperError ? error.code : 'HELPER_EXITED'
      const message = error instanceof Error ? error.message : 'Helper handshake failed'
      this.dropChild(child, code, message)
      try { child.kill() } catch { /* ignore */ }
      throw error
    }
  }

  private parseHello(raw: unknown, childPid: number | undefined): CuaHelperHelloResult {
    const hello = asRecord(raw)
    if (!hello) throw new CuaHelperError('PROTOCOL_ERROR', 'Helper hello response must be an object')
    const protocol = requireNumberField(hello, 'protocol', 'protocol')
    if (protocol !== PROTOCOL_VERSION) {
      throw new CuaHelperError(
        'PROTOCOL_MISMATCH',
        `Helper protocol ${protocol} does not match the required protocol ${PROTOCOL_VERSION}`,
      )
    }
    const name = requireStringField(hello, 'name', 'name')
    const helperVersion = requireStringField(hello, 'helperVersion', 'helperVersion')
    const pid = requireNumberField(hello, 'pid', 'pid')
    if (!Number.isInteger(pid) || pid <= 0) throw new CuaHelperError('PROTOCOL_ERROR', 'Helper hello pid must be a positive integer')
    if (childPid !== undefined && pid !== childPid) {
      throw new CuaHelperError('PROTOCOL_ERROR', `Helper hello pid ${pid} does not match the spawned process ${childPid}`)
    }
    const arch = requireStringField(hello, 'arch', 'arch')
    const osBuild = requirePositiveNumberField(hello, 'osBuild', 'osBuild')
    const capabilities = requireRecordField(hello, 'capabilities', 'capabilities')
    const limits = requireRecordField(hello, 'limits', 'limits')
    const captureBackends = asRecord(capabilities.captureBackends)
    const metadata = asRecord(capabilities.metadata)
    const stream = parseStreamCapabilities(capabilities.stream)
    const overlay = parseOverlayCapabilities(capabilities.overlay)
    const inputExtras = parseInputExtras(capabilities.inputExtras)
    const uiaExtras = parseUiaExtras(capabilities.uiaExtras)
    const environment = asRecord(hello.environment)
    const displays = environment && Array.isArray(environment.displays)
      ? environment.displays
          .map((item) => parseMonitorInfo(item))
          .filter((item): item is MonitorInfo => item !== null)
      : undefined
    return {
      protocol,
      name,
      helperVersion,
      pid,
      arch,
      osBuild,
      capabilities: {
        interactiveDesktop: requireBooleanField(capabilities, 'interactiveDesktop', 'capabilities.interactiveDesktop'),
        uia: requireBooleanField(capabilities, 'uia', 'capabilities.uia'),
        capture: requireStringField(capabilities, 'capture', 'capabilities.capture'),
        input: requireStringField(capabilities, 'input', 'capabilities.input'),
        ...(typeof capabilities.windowMetadata === 'boolean'
          ? { windowMetadata: capabilities.windowMetadata }
          : {}),
        ...(typeof captureBackends?.wgc === 'boolean' || typeof captureBackends?.printWindow === 'boolean'
          ? {
              captureBackends: {
                ...(typeof captureBackends.wgc === 'boolean' ? { wgc: captureBackends.wgc } : {}),
                ...(typeof captureBackends.printWindow === 'boolean' ? { printWindow: captureBackends.printWindow } : {}),
              },
            }
          : {}),
        ...(Array.isArray(capabilities.uiaPatterns)
          ? { uiaPatterns: capabilities.uiaPatterns.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(typeof capabilities.inputForegroundOnly === 'boolean'
          ? { inputForegroundOnly: capabilities.inputForegroundOnly }
          : {}),
        ...(typeof metadata?.aumid === 'boolean' || typeof metadata?.packageFamily === 'boolean' || typeof metadata?.ownerWindow === 'boolean'
          ? {
              metadata: {
                ...(typeof metadata.aumid === 'boolean' ? { aumid: metadata.aumid } : {}),
                ...(typeof metadata.packageFamily === 'boolean' ? { packageFamily: metadata.packageFamily } : {}),
                ...(typeof metadata.ownerWindow === 'boolean' ? { ownerWindow: metadata.ownerWindow } : {}),
              },
            }
          : {}),
        ...(typeof capabilities.dpiAwareness === 'string' && capabilities.dpiAwareness.length > 0
          ? { dpiAwareness: capabilities.dpiAwareness }
          : {}),
        ...(Array.isArray(capabilities.inputModes)
          ? { inputModes: capabilities.inputModes.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(stream ? { stream } : {}),
        ...(overlay ? { overlay } : {}),
        ...(inputExtras ? { inputExtras } : {}),
        ...(uiaExtras ? { uiaExtras } : {}),
      },
      ...(environment
        ? {
            environment: {
              ...(typeof environment.sessionId === 'number' && Number.isFinite(environment.sessionId)
                ? { sessionId: environment.sessionId }
                : {}),
              ...(typeof environment.integrity === 'string' ? { integrity: environment.integrity } : {}),
              ...(typeof environment.elevated === 'boolean' ? { elevated: environment.elevated } : {}),
              ...(typeof environment.interactiveDesktop === 'boolean'
                ? { interactiveDesktop: environment.interactiveDesktop }
                : {}),
              ...(typeof environment.monitors === 'number' && Number.isFinite(environment.monitors)
                ? { monitors: environment.monitors }
                : {}),
              ...(typeof environment.primaryDpi === 'number' && Number.isFinite(environment.primaryDpi)
                ? { primaryDpi: environment.primaryDpi }
                : {}),
              ...(typeof environment.mixedDpi === 'boolean' ? { mixedDpi: environment.mixedDpi } : {}),
              ...(Array.isArray(environment.monitorScales)
                ? {
                    monitorScales: environment.monitorScales.filter(
                      (item): item is number => typeof item === 'number' && Number.isFinite(item),
                    ),
                  }
                : {}),
              ...(displays ? { displays } : {}),
            },
          }
        : {}),
      limits: {
        maxRequestBytes: requirePositiveNumberField(limits, 'maxRequestBytes', 'limits.maxRequestBytes'),
        maxResponseBytes: requirePositiveNumberField(limits, 'maxResponseBytes', 'limits.maxResponseBytes'),
        maxScreenshotBytes: requirePositiveNumberField(limits, 'maxScreenshotBytes', 'limits.maxScreenshotBytes'),
        maxImageSide: requirePositiveNumberField(limits, 'maxImageSide', 'limits.maxImageSide'),
      },
    }
  }

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child || !this.decoder) return
      let frames: unknown[]
      try {
        frames = this.decoder.push(chunk)
      } catch (error) {
        const code = error instanceof CuaHelperError ? error.code : 'PROTOCOL_ERROR'
        const message = error instanceof Error ? error.message : String(error)
        this.failProtocol(child, code, message)
        return
      }
      for (const frame of frames) {
        if (this.child !== child) break
        this.handleFrame(child, frame)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.stderrRemainder += chunk
      const lines = this.stderrRemainder.split(/\r?\n/)
      this.stderrRemainder = lines.pop() ?? ''
      if (this.stderrRemainder.length > 4096) this.stderrRemainder = this.stderrRemainder.slice(-4096)
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed) this.onDiagnostic?.(trimmed)
      }
    })
    child.stdin.on('error', (error: Error) => {
      this.handleChildGone(child, 'HELPER_EXITED', `Helper stdin failed: ${error.message}`)
    })
    child.on('error', (error: Error) => {
      this.handleChildGone(child, 'HELPER_SPAWN_FAILED', `Failed to start helper: ${error.message}`)
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const suffix = signal ? `, signal ${signal}` : ''
      this.handleChildGone(child, 'HELPER_EXITED', `Helper exited (code ${code ?? 'null'}${suffix})`)
    })
  }

  private handleFrame(child: ChildProcessWithoutNullStreams, frame: unknown): void {
    const record = asRecord(frame)
    if (!record) {
      this.failProtocol(child, 'PROTOCOL_ERROR', 'Helper sent a non-object frame')
      return
    }
    if (typeof record.ok !== 'boolean') {
      this.failProtocol(child, 'PROTOCOL_ERROR', 'Helper frame is missing ok')
      return
    }
    const rawId = record.id
    if (rawId === null) {
      if (record.ok === false) {
        this.rejectAllPending(toHelperError(record.error, 'PROTOCOL_ERROR', 'Helper rejected the request'))
      } else {
        this.failProtocol(child, 'PROTOCOL_ERROR', 'Helper sent a response without an id')
      }
      return
    }
    if (typeof rawId !== 'number' || !Number.isFinite(rawId)) {
      this.failProtocol(child, 'PROTOCOL_ERROR', 'Helper frame has an invalid id')
      return
    }
    const pending = this.pending.get(rawId)
    if (!pending) {
      this.failProtocol(child, 'PROTOCOL_ERROR', `Helper replied to unknown request ${rawId}`)
      return
    }
    if (record.ok) pending.resolve(record.result)
    else pending.reject(toHelperError(record.error, 'INTERNAL', 'Helper request failed'))
  }

  private failProtocol(child: ChildProcessWithoutNullStreams, code: string, message: string): void {
    this.dropChild(child, code, message)
    try { child.kill() } catch { /* ignore */ }
  }

  private handleChildGone(child: ChildProcessWithoutNullStreams, code: string, message: string): void {
    this.dropChild(child, code, message)
    try { child.kill() } catch { /* ignore */ }
  }

  private dropChild(child: ChildProcessWithoutNullStreams, code: string, message: string): void {
    if (this.child !== child) return
    this.child = null
    this.decoder = null
    this.helperInfo = null
    this.rejectAllPending(new CuaHelperError(code, message))
  }

  private rejectAllPending(error: CuaHelperError): void {
    if (this.pending.size === 0) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) entry.reject(error)
  }

  private sendRequest<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const child = this.child
      if (!child || child.exitCode !== null) {
        reject(new CuaHelperError('HELPER_EXITED', 'Helper is not running'))
        return
      }
      if (signal?.aborted) {
        reject(new CuaHelperError('CANCELLED', 'Request cancelled'))
        return
      }
      const id = this.nextId++
      let encoded: Buffer
      try {
        encoded = encodeFrame({ id, method, params })
      } catch (error) {
        reject(new CuaHelperError('INVALID_REQUEST', error instanceof Error ? error.message : String(error)))
        return
      }
      if (encoded.length > MAX_REQUEST_BYTES + FRAME_HEADER_BYTES) {
        reject(new CuaHelperError('INVALID_REQUEST', 'Request exceeds the 1 MiB helper request limit'))
        return
      }

      let settled = false
      let aborted = false
      let timedOut = false
      let cancelSent = false
      let timer: NodeJS.Timeout | null = null
      let graceTimer: NodeJS.Timeout | undefined
      let abortListener: (() => void) | undefined

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (graceTimer) clearTimeout(graceTimer)
        if (signal && abortListener) signal.removeEventListener('abort', abortListener)
        this.pending.delete(id)
      }
      const terminate = (error: CuaHelperError) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
        this.dropChild(child, error.code, error.message)
        try { child.kill() } catch { /* ignore */ }
      }
      const sendCancel = () => {
        if (cancelSent) return
        cancelSent = true
        try {
          if (child.stdin.writable) child.stdin.write(encodeFrame({ kind: 'cancel', id }))
        } catch {
          // The exit handler will settle this request if the pipe is gone.
        }
        graceTimer = setTimeout(() => {
          if (settled) return
          const error = aborted
            ? new CuaHelperError('CANCELLED', 'Request cancelled')
            : new CuaHelperError('HELPER_HUNG', `Helper did not settle ${method} after cancellation`)
          terminate(error)
        }, this.cancelGraceMs)
      }
      const settleValue = (value: unknown) => {
        if (settled) return
        if (aborted) {
          settled = true
          cleanup()
          reject(new CuaHelperError('CANCELLED', 'Request cancelled'))
          return
        }
        if (timedOut) {
          settled = true
          cleanup()
          reject(new CuaHelperError('HELPER_HUNG', `Helper did not respond to ${method} within ${timeoutMs} ms`))
          return
        }
        settled = true
        cleanup()
        resolve(value as T)
      }
      const settleError = (error: CuaHelperError) => {
        if (settled) return
        if (aborted) {
          settled = true
          cleanup()
          reject(new CuaHelperError('CANCELLED', 'Request cancelled'))
          return
        }
        if (timedOut) {
          settled = true
          cleanup()
          reject(new CuaHelperError('HELPER_HUNG', `Helper did not respond to ${method} within ${timeoutMs} ms`))
          return
        }
        settled = true
        cleanup()
        reject(error)
      }

      this.pending.set(id, { resolve: settleValue, reject: settleError })
      timer = setTimeout(() => {
        if (settled) return
        timedOut = true
        sendCancel()
      }, timeoutMs)
      if (signal) {
        abortListener = () => {
          if (settled) return
          aborted = true
          sendCancel()
        }
        signal.addEventListener('abort', abortListener, { once: true })
      }
      try {
        child.stdin.write(encoded)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        terminate(new CuaHelperError('HELPER_EXITED', `Failed to write to helper: ${message}`))
      }
    })
  }
}