// Narrow, panel-scoped state stream contract for App Plugin panels.
//
// This is deliberately NOT a generic cross-plugin event bus: a plugin may
// publish state only for one of its own manifest-declared panels and a session
// id, the host keeps the latest value (no history), frames are bounded in
// size, and the stream is rate-limited. A panel connects to the same channel
// through `PluginPanelServices.watchPanelState`.

export const PLUGIN_PANEL_STATE_MAX_BYTES = 64 * 1024
export const PLUGIN_PANEL_STATE_MAX_PER_MINUTE = 240
export const PLUGIN_PANEL_STATE_BURST = 24

export interface PluginPanelStateFrame {
  pluginId: string
  panelId: string
  sessionId: string
  /** Host-assigned monotonically increasing revision for this panel/session. */
  revision: number
  state: unknown
}

/** Validate a panel state payload: a JSON object within the byte cap. Returns
 *  the byte length on success or an error string. */
export function validatePanelStatePayload(state: unknown): { ok: true; bytes: number } | { ok: false; error: string } {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, error: 'panel state must be a JSON object' }
  }
  let json: string
  try {
    json = JSON.stringify(state)
  } catch {
    return { ok: false, error: 'panel state is not JSON-serializable' }
  }
  if (json === undefined) return { ok: false, error: 'panel state is not JSON-serializable' }
  const bytes = new TextEncoder().encode(json).length
  if (bytes > PLUGIN_PANEL_STATE_MAX_BYTES) {
    return { ok: false, error: `panel state exceeds ${PLUGIN_PANEL_STATE_MAX_BYTES} bytes` }
  }
  return { ok: true, bytes }
}
