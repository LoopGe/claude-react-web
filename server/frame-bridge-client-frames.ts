// Inbound client-frame dispatcher for one WebSocket/MessagePort connection.
// Owns parsing and per-frame validation/dispatch only; all connection state
// (subscription maps, capabilities, channel openers) stays owned by
// SessionConnection through the narrow ClientFrameHost surface below.

import type { SessionBroadcaster } from './session-types.js'
import type { AppPluginBroadcaster } from './app-plugins/event-bus.js'
import type { SubagentTranscriptSource } from './subagent-transcript-source.js'
import type {
  WsClientFrame,
  WsAppPluginMediaSubscribe,
  WsAppPluginMediaUnsubscribe,
  WsSubagentTranscriptSubscribe,
  WsSubagentTranscriptUnsubscribe,
  WsTaskOutputSubscribe,
  WsTaskOutputUnsubscribe,
  WsTeamSubscribe,
  WsTeamUnsubscribe,
  WsTerminalSubscribe,
  WsTerminalUnsubscribe,
  WsTerminalCreate,
  WsTerminalInput,
  WsTerminalResize,
  WsTerminalResync,
  WsTerminalClose,
} from './ws-protocol.js'
import type { FrameSink } from './frame-bridge-helpers.js'
import { MAX_PANEL_MEDIA_SUBSCRIPTIONS, panelMediaKey } from './frame-bridge-helpers.js'

export interface ClientFrameHost {
  readonly sink: FrameSink
  readonly sm: SessionBroadcaster
  readonly appPlugins?: AppPluginBroadcaster
  readonly subagentTranscripts?: SubagentTranscriptSource
  isClosed(): boolean
  setCapabilities(capabilities: readonly unknown[]): void
  startSession(sessionId: string, orderedRebase: boolean): Promise<void>
  stopSession(sessionId: string): void
  openTeamChannel(rootId: string): void
  openTerminalChannel(sessionId: string, reportErrors: boolean): void
  runTerminalOp(kind: string, sessionId: string, op: () => void): void
  readonly subscribeCapability: Map<string, boolean>
  readonly starting: Set<string>
  readonly startingRetry: Set<string>
  readonly startingCancelled: Set<string>
  readonly subs: { has(sessionId: string): boolean }
  readonly subagentSubs: Map<string, { unsubscribe: () => void }>
  readonly taskOutputSubs: Map<string, { unsubscribe: () => void }>
  readonly teamSubs: Map<string, { unsubscribe: () => void }>
  readonly teamStarting: Set<string>
  readonly teamCancelled: Set<string>
  readonly teamResubscribe: Set<string>
  readonly terminalSubs: Map<string, { unsubscribe: () => void }>
  readonly mediaSubs: Map<string, { unsubscribe: () => void }>
}

/** Handle one client frame. `input` is a raw JSON string (WebSocket) or an
 *  already-decoded object (structured-clone transports like MessagePort). */
export function handleClientFrame(host: ClientFrameHost, input: string | object): void {
  let frame: WsClientFrame
  if (typeof input === 'string') {
    try {
      frame = JSON.parse(input) as WsClientFrame
    } catch {
      host.sink.send({ kind: 'error', message: 'invalid JSON frame' })
      return
    }
  } else {
    frame = input as WsClientFrame
  }
  if (!frame || typeof frame !== 'object' || typeof frame.kind !== 'string') {
    host.sink.send({ kind: 'error', message: 'frame missing kind' })
    return
  }

    switch (frame.kind) {
      case 'hello': {
        const capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : []
        host.setCapabilities(capabilities)
        return
      }
      case 'subscribe':
        if (typeof frame.sessionId === 'string' && frame.sessionId) {
          // Remember the latest declaration: a subscribe that lands while
          // another is in flight queues a retry (startingRetry), which must
          // re-run with THIS frame's capability, not the first frame's.
          host.subscribeCapability.set(frame.sessionId, frame.orderedRebase === true)
          void host.startSession(frame.sessionId, frame.orderedRebase === true)
        }
        break
      case 'unsubscribe':
        if (typeof frame.sessionId === 'string' && frame.sessionId) {
          host.startingRetry.delete(frame.sessionId)
          host.subscribeCapability.delete(frame.sessionId)
          if (host.starting.has(frame.sessionId) && !host.subs.has(frame.sessionId)) {
            host.startingCancelled.add(frame.sessionId)
          }
          host.stopSession(frame.sessionId)
        }
        break
      case 'ping':
        host.sink.send({ kind: 'pong', nonce: frame.nonce })
        break
      case 'subagent-transcript-subscribe': {
        const f = frame as WsSubagentTranscriptSubscribe
        if (typeof f.sessionId !== 'string' || typeof f.agentId !== 'string' || !f.sessionId || !f.agentId) {
          host.sink.send({ kind: 'error', message: 'subagent-transcript-subscribe: sessionId/agentId required' })
          return
        }
        if (!host.subagentTranscripts) {
          host.sink.send({ kind: 'error', message: 'subagent transcript streaming unavailable' })
          return
        }
        const key = `${f.sessionId}::${f.agentId}`
        if (host.subagentSubs.has(key)) return // duplicate subscribe — snapshot already streaming
        let sub: ReturnType<SubagentTranscriptSource['subscribeSubagentTranscript']>
        try {
          sub = host.subagentTranscripts.subscribeSubagentTranscript(f.sessionId, f.agentId)
        } catch (err) {
          host.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            message: `subagent-transcript subscribe: ${(err as Error).message}`,
          })
          return
        }
        host.subagentSubs.set(key, sub)
        void (async () => {
          try {
            for await (const ev of sub.iterable) {
              if (host.isClosed()) return
              host.sink.send({ kind: 'subagent-transcript', sessionId: ev.sessionId, agentId: ev.agentId, reset: ev.reset, frames: ev.frames })
            }
          } catch (err) {
            if (!host.isClosed()) host.sink.send({ kind: 'error', message: `subagent-transcript channel: ${(err as Error).message}` })
          }
        })()
        return
      }
      case 'task-output-subscribe': {
        const f = frame as WsTaskOutputSubscribe
        if (typeof f.sessionId !== 'string' || typeof f.taskId !== 'string' || !f.sessionId || !f.taskId) {
          host.sink.send({ kind: 'error', message: 'task-output-subscribe: sessionId/taskId required' })
          return
        }
        const key = `${f.sessionId}::${f.taskId}`
        if (host.taskOutputSubs.has(key)) return // duplicate subscribe — already streaming
        let out: ReturnType<SessionBroadcaster['subscribeTaskOutput']>
        try {
          out = host.sm.subscribeTaskOutput(f.sessionId, f.taskId)
        } catch (err) {
          host.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            taskId: f.taskId,
            message: `task-output subscribe: ${(err as Error).message}`,
          })
          return
        }
        if (out.kind === 'unavailable') {
          // The cause rides the frame: the pane explains it in the user's
          // language and falls back to the spool / capped result instead of
          // showing one session-blaming sentence for every miss.
          host.sink.send({
            kind: 'error',
            sessionId: f.sessionId,
            taskId: f.taskId,
            reason: out.reason,
            message: `task output streaming unavailable (${out.reason})`,
          })
          return
        }
        host.taskOutputSubs.set(key, out)
        // Bind the narrowed variant: a `let` narrowing does not survive into
        // the async closure below.
        const sub = out
        void (async () => {
          try {
            for await (const delta of sub.iterable) {
              if (host.isClosed()) return
              host.sink.send({ kind: 'task-output', sessionId: f.sessionId, taskId: f.taskId, ...delta })
            }
          } catch (err) {
            if (!host.isClosed()) {
              host.sink.send({
                kind: 'error',
                sessionId: f.sessionId,
                taskId: f.taskId,
                message: `task-output channel: ${(err as Error).message}`,
              })
            }
          }
        })()
        return
      }
      case 'task-output-unsubscribe': {
        const f = frame as WsTaskOutputUnsubscribe
        const key = `${f.sessionId}::${f.taskId}`
        const sub = host.taskOutputSubs.get(key)
        if (sub) {
          sub.unsubscribe()
          host.taskOutputSubs.delete(key)
        }
        return
      }
      case 'subagent-transcript-unsubscribe': {
        const f = frame as WsSubagentTranscriptUnsubscribe
        const key = `${f.sessionId}::${f.agentId}`
        const sub = host.subagentSubs.get(key)
        if (sub) {
          sub.unsubscribe()
          host.subagentSubs.delete(key)
        }
        return
      }
      case 'team-subscribe': {
        const f = frame as WsTeamSubscribe
        if (typeof f.rootId !== 'string' || !f.rootId) {
          host.sink.send({ kind: 'error', message: 'team-subscribe: rootId required' })
          return
        }
        if (host.teamSubs.has(f.rootId)) return
        if (host.teamStarting.has(f.rootId)) {
          // A subscribe racing a cancelled in-flight open (unsubscribe+resubscribe
          // before the manager resolves) must reopen once that open settles.
          if (host.teamCancelled.has(f.rootId)) host.teamResubscribe.add(f.rootId)
          return
        }
        host.teamResubscribe.delete(f.rootId)
        host.openTeamChannel(f.rootId)
        return
      }
      case 'team-unsubscribe': {
        const f = frame as WsTeamUnsubscribe
        if (typeof f.rootId !== 'string' || !f.rootId) return
        host.teamResubscribe.delete(f.rootId)
        if (host.teamStarting.has(f.rootId)) host.teamCancelled.add(f.rootId)
        const sub = host.teamSubs.get(f.rootId)
        if (sub) {
          host.teamSubs.delete(f.rootId)
          sub.unsubscribe()
        }
        return
      }
      case 'terminal-subscribe': {
        const f = frame as WsTerminalSubscribe
        if (typeof f.sessionId !== 'string' || !f.sessionId) {
          host.sink.send({ kind: 'error', message: 'terminal-subscribe: sessionId required' })
          return
        }
        host.openTerminalChannel(f.sessionId, true)
        return
      }
      case 'terminal-unsubscribe': {
        const f = frame as WsTerminalUnsubscribe
        const sub = host.terminalSubs.get(f.sessionId)
        if (sub) {
          host.terminalSubs.delete(f.sessionId)
          sub.unsubscribe()
        }
        return
      }
      case 'app-plugin-media-subscribe': {
        const f = frame as WsAppPluginMediaSubscribe
        if (
          typeof f.pluginId !== 'string' || !f.pluginId
          || typeof f.panelId !== 'string' || !f.panelId
          || typeof f.sessionId !== 'string' || !f.sessionId
        ) {
          host.sink.send({ kind: 'error', message: 'app-plugin-media-subscribe: pluginId/panelId/sessionId required' })
          return
        }
        const subscribePanelMedia = host.appPlugins?.subscribePanelMedia
        if (!subscribePanelMedia) {
          host.sink.send({ kind: 'error', message: 'panel media unavailable' })
          return
        }
        const key = panelMediaKey(f.pluginId, f.panelId, f.sessionId)
        // Duplicate subscribe for the same key replaces the previous callback
        // (no leak); a NEW key beyond the cap is refused.
        const existing = host.mediaSubs.get(key)
        if (existing) {
          host.mediaSubs.delete(key)
          existing.unsubscribe()
        } else if (host.mediaSubs.size >= MAX_PANEL_MEDIA_SUBSCRIPTIONS) {
          host.sink.send({ kind: 'error', message: 'panel media subscription limit reached' })
          return
        }
        const sink = host.sink
        let unsubscribe: () => void
        try {
          unsubscribe = subscribePanelMedia.call(host.appPlugins, f.pluginId, f.panelId, f.sessionId, (data) =>
            sink.sendBinary ? sink.sendBinary(data) : false,
          )
        } catch (err) {
          host.sink.send({ kind: 'error', message: `panel media subscribe: ${(err as Error).message}` })
          return
        }
        host.mediaSubs.set(key, { unsubscribe })
        return
      }
      case 'app-plugin-media-unsubscribe': {
        const f = frame as WsAppPluginMediaUnsubscribe
        if (typeof f.pluginId !== 'string' || typeof f.panelId !== 'string' || typeof f.sessionId !== 'string') return
        const key = panelMediaKey(f.pluginId, f.panelId, f.sessionId)
        const sub = host.mediaSubs.get(key)
        if (sub) {
          host.mediaSubs.delete(key)
          sub.unsubscribe()
        }
        return
      }
      case 'terminal-create': {
        const f = frame as WsTerminalCreate
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.cols !== 'number' || typeof f.rows !== 'number') {
          host.sink.send({ kind: 'error', message: 'terminal-create: sessionId/cols/rows required' })
          return
        }
        // A create after a server-side channel end (sleep / GC dispose ended
        // the pushable and released the entry) revives the channel: the
        // creator expects to see the shell it just spawned. Failures stay
        // quiet here — the create op itself surfaces them.
        if (!host.terminalSubs.has(f.sessionId)) host.openTerminalChannel(f.sessionId, false)
        host.runTerminalOp(f.kind, f.sessionId, () => {
          const snapshot = host.sm.terminalCreate(f.sessionId, f.cols, f.rows)
          host.sink.send({ kind: 'terminal-snapshot', sessionId: f.sessionId, snapshot })
        })
        return
      }
      case 'terminal-input': {
        const f = frame as WsTerminalInput
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId || typeof f.data !== 'string') {
          host.sink.send({ kind: 'error', message: 'terminal-input: sessionId/terminalId/data required' })
          return
        }
        host.runTerminalOp(f.kind, f.sessionId, () => {
          host.sm.terminalInput(f.sessionId, f.terminalId, f.data)
        })
        return
      }
      case 'terminal-resize': {
        const f = frame as WsTerminalResize
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId || typeof f.cols !== 'number' || typeof f.rows !== 'number') {
          host.sink.send({ kind: 'error', message: 'terminal-resize: sessionId/terminalId/cols/rows required' })
          return
        }
        host.runTerminalOp(f.kind, f.sessionId, () => {
          host.sm.terminalResize(f.sessionId, f.terminalId, f.cols, f.rows)
        })
        return
      }
      case 'terminal-resync': {
        const f = frame as WsTerminalResync
        if (typeof f.sessionId !== 'string' || !f.sessionId || typeof f.terminalId !== 'string' || !f.terminalId) {
          host.sink.send({ kind: 'error', message: 'terminal-resync: sessionId/terminalId required' })
          return
        }
        // Seq-gap recovery: answer the CURRENT snapshot (the manager's
        // terminalId/seq/screen), never a replay of raw output.
        host.runTerminalOp(f.kind, f.sessionId, () => {
          host.sink.send({ kind: 'terminal-snapshot', sessionId: f.sessionId, snapshot: host.sm.terminalSnapshot(f.sessionId) })
        })
        return
      }
      case 'terminal-close': {
        const f = frame as WsTerminalClose
        if (typeof f.sessionId !== 'string' || !f.sessionId) {
          host.sink.send({ kind: 'error', message: 'terminal-close: sessionId required' })
          return
        }
        host.runTerminalOp(f.kind, f.sessionId, () => {
          host.sm.terminalClose(f.sessionId)
        })
        return
      }
      default:
        // Exhaustiveness check — a new client-side kind we don't know.
        host.sink.send({ kind: 'error', message: `unknown kind: ${(frame as { kind: string }).kind}` })
    }
  
}
