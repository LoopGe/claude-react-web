// Shapes exchanged between the service half's typed RPC contract and the panel.
// Kept free of Node imports so the browser client bundle can include it.

import type { QueryCondition, Selector } from './query.js'

export interface ActivityEntry {
  tool: string
  argsSummary: string
  durationMs: number
  ok: boolean
  resultSummary: string
  ts: number
  /** Application the active window belonged to when the call ran. */
  appName?: string
}

export interface PanelPreview {
  mimeType: string
  data: string
  width: number
  height: number
  capturedAt: number
}

/** Preview metadata pushed in the panel stream; bytes are fetched on demand. */
export interface PanelPreviewRef {
  captureId: string
  mimeType: string
  width: number
  height: number
  capturedAt: number
}

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

/** Display a window was last observed/captured on (additive helper field). */
export interface MonitorInfo {
  id: string
  deviceName: string
  bounds: Bounds
  dpi: number
  scale: number
  primary: boolean
}

export interface WindowDisplayState {
  dpi: number
  monitor: MonitorInfo
}

/** Text-input state reported by the helper's typeText result. */
export interface ImeState {
  inputMode: string
  keyboardLayout: string | null
  imeOpen: boolean | null
  imeLikely: boolean
}

/** Desktop monitor summary from the helper hello environment. */
export interface PanelDisplayState {
  monitors: number
  primaryDpi: number
  mixedDpi: boolean
  monitorScales: number[]
  /** Per-monitor descriptors when the helper reports them (additive). */
  displays?: MonitorInfo[]
}

/** Live screen-stream capability reported by the helper hello (additive). */
export interface PanelStreamCapabilities {
  supported: boolean
  maxFps: number
  maxSide: number
  maxFrameBytes: number
  formats: string[]
  targets: string[]
}

export type ScreenStreamState = 'starting' | 'active' | 'stopped' | 'error'
export type ScreenStreamTarget = 'desktop' | 'monitor'

/** Status view of the panel-initiated live screen stream for one session. */
export interface ScreenStreamView {
  active: boolean
  state: ScreenStreamState
  target: ScreenStreamTarget
  monitorId: string | null
  fps: number
  width: number
  height: number
  seq: number
  startedAt: number
  expiresAt: number
  reason?: string
  lastError?: { code: string; message: string } | null
}

/** Binary screen frame published over the host panel-media channel. */
export interface PanelMediaFrame {
  streamId: string
  seq: number
  mimeType: 'image/jpeg'
  width: number
  height: number
  capturedAt: number
  bytes: Uint8Array
}

/** Screen-overlay capability reported by the helper hello (additive). */
export interface PanelOverlayCapabilities {
  supported: boolean
  kinds: string[]
  maxElements: number
  maxTextLength: number
  maxTtlMs: number
  /** Overlay windows are excluded from screen captures on this helper host. */
  captureExcluded: boolean
}

/** Small session view of active annotations (status.overlay). */
export interface PanelOverlayView {
  supported: boolean
  active: boolean
  count: number
}

export type CapabilityState = 'ready' | 'degraded' | 'unavailable' | 'unknown'

export interface CapabilityDiagnostic {
  id: 'helper' | 'desktop' | 'capture' | 'uia' | 'input' | 'metadata' | 'preview' | 'clipboard' | 'overlay'
  state: CapabilityState
  reason?: string
  detail?: string
  lastCheckedAt: number
  lastError?: { code: string; message: string; at: number }
}

export interface PanelHelperInfo {
  version: string
  capture: string
  input: string
  interactiveDesktop: boolean
  maxImageSide: number
  /** Windows DPI awareness mode reported by the helper (e.g. perMonitorV2). */
  dpiAwareness?: string
  /** Input modes supported by the helper (e.g. unicode text). */
  inputModes?: string[]
  /** Live screen-stream capability when reported by the helper (additive). */
  stream?: PanelStreamCapabilities
  /** Screen-overlay capability when reported by the helper (additive). */
  overlay?: PanelOverlayCapabilities
}

export interface WatchRuleView {
  id: string
  selector: Selector
  intervalMs: number
  createdAt: number
  expiresAt: number
  state: 'active' | 'stopped' | 'expired'
  reason?: string
  lastCaptureAt?: number
  lastError?: string
}

export interface PanelStatus {
  supported: boolean
  problem: string | null
  running: boolean
  helper: PanelHelperInfo | null
  appId: string | null
  appName: string | null
  windowId: string | null
  windowTitle: string | null
  snapshotId: string | null
  captureId: string | null
  /** Capture id of the latest panel preview (may be a background rule capture). */
  previewCaptureId?: string | null
  preview: PanelPreview | null
  activity: ActivityEntry[]
  diagnostics?: CapabilityDiagnostic[]
  rules?: WatchRuleView[]
  /** Desktop monitor summary from the helper hello environment. */
  display?: PanelDisplayState | null
  /** Display the active window was last observed/captured on. */
  windowDisplay?: WindowDisplayState | null
  /** Latest text-input/IME state from a typeText call. */
  ime?: ImeState | null
  /** Panel-initiated live screen stream state (null when none was started). */
  stream: ScreenStreamView | null
  /** Active screen annotations for this session (additive). */
  overlay?: PanelOverlayView
  /** Keys/buttons this session currently holds down (additive, helper 0.7.0). */
  heldInputs?: string[]
}

/** Panel stream state: same status shape without preview bytes. */
export type PanelStreamStatus = Omit<PanelStatus, 'preview' | 'previewCaptureId'> & {
  previewRef: PanelPreviewRef | null
}

export interface PanelStreamState {
  status: PanelStreamStatus
  sessionApps: SessionAppView[]
}

export type { QueryCondition, Selector }

export type AuditAction =
  | 'allow-session'
  | 'allow-always'
  | 'deny'
  | 'deny-always'
  | 'revoke-always'
  | 'clear-denied'
  | 'revoke-session'

export interface AuditEntry {
  ts: number
  action: AuditAction
  appId: string
  appName: string
  executablePath?: string
  sessionId?: string
}

export interface AppGrantView {
  id: string
  name: string
  executablePath?: string
}

export interface PermissionStateView {
  allowedApps: AppGrantView[]
  blockedApps: AppGrantView[]
  persistent: boolean
  audit: AuditEntry[]
}

export interface SessionAppView extends AppGrantView {
  always: boolean
  alwaysDeny: boolean
}
