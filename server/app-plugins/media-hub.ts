// Per-key fan-out hub for the binary App Plugin panel-media channel.
//
// Deliberately NOT a generic binary pub/sub: subscribers are keyed by
// (pluginId, panelId, sessionId) and only receive frames the plugin service
// published for its own declared panel/session through `ctx.panelMedia`.
// `publish` encodes the binary envelope ONCE (shared/app-plugins/media.ts) and
// hands the same Uint8Array to every subscriber callback (a WS/MessagePort
// sink), so N tabs cost one header serialize + one payload copy per frame.
// No history: frames are latest-wins and dropped by backpressure at the sink.

import {
  encodePluginPanelMediaFrame,
  type PluginPanelMediaFrameInput,
  type PluginPanelMediaHeader,
} from '../../shared/app-plugins/media.js'

/** Sink callback for one subscribed connection. Returns whether the transport
 *  accepted the frame; a false (backpressure/closed) does NOT count as "no
 *  watcher" — publish's return value reports watcher presence only. */
export type PanelMediaSend = (data: Uint8Array) => boolean

function mediaKey(pluginId: string, panelId: string, sessionId: string): string {
  return `${pluginId}\u0000${panelId}\u0000${sessionId}`
}

export class AppPluginMediaHub {
  private readonly subscribers = new Map<string, Set<PanelMediaSend>>()

  /** Register one connection's sink for a panel/session. Returns an
   *  idempotent unsubscribe. */
  subscribe(pluginId: string, panelId: string, sessionId: string, send: PanelMediaSend): () => void {
    const key = mediaKey(pluginId, panelId, sessionId)
    let set = this.subscribers.get(key)
    if (!set) {
      set = new Set()
      this.subscribers.set(key, set)
    }
    set.add(send)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.subscribers.get(key)
      if (!current) return
      current.delete(send)
      if (current.size === 0) this.subscribers.delete(key)
    }
  }

  /** Encode the envelope once and fan it out to every subscriber for the key.
   *  Returns true when at least one subscriber is registered (watcher
   *  presence), false when nobody is listening or the frame could not be
   *  encoded. A subscriber whose sink drops the frame (backpressure) still
   *  counts as present. */
  publish(pluginId: string, panelId: string, sessionId: string, frame: PluginPanelMediaFrameInput): boolean {
    const set = this.subscribers.get(mediaKey(pluginId, panelId, sessionId))
    if (!set || set.size === 0) return false
    const header: PluginPanelMediaHeader = {
      pluginId,
      panelId,
      sessionId,
      streamId: frame.streamId,
      seq: frame.seq,
      mimeType: frame.mimeType,
      width: frame.width,
      height: frame.height,
      capturedAt: frame.capturedAt,
      byteLength: frame.bytes.byteLength,
    }
    let envelope: Uint8Array
    try {
      envelope = encodePluginPanelMediaFrame(header, frame.bytes)
    } catch {
      return false
    }
    // Snapshot so a sink that unsubscribes during delivery cannot mutate the
    // iteration; a throwing sink must not starve the others.
    for (const send of [...set]) {
      try {
        send(envelope)
      } catch {
        /* a subscriber sink must never break fan-out */
      }
    }
    return true
  }
}
