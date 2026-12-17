// Shapes exchanged between the service half's session RPC and the panel.
// Kept free of Node imports so the browser client bundle can include it.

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

export interface PanelHelperInfo {
  version: string
  capture: string
  input: string
  interactiveDesktop: boolean
  maxImageSide: number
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
  preview: PanelPreview | null
  activity: ActivityEntry[]
}