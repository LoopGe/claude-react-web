//
// Live tail of ONE background shell / monitor run (native provider).
//
// The server keeps a bounded ring of the run's stdout/stderr; the WS
// `task-output` channel serves it as a `reset` snapshot followed by coalesced
// increments, and ends with a `closed` item when the run settles. This hook
// is a plain hook state store rather than a session-store registry entry: the
// tail is ephemeral, keyed by (session, task), and exists only while the
// Tasks panel has the row expanded.
//
// Contract mirrors `useSubagentTranscriptStore`: subscribe via a session
// listener, release the channel on unmount. No REST bootstrap — the
// subscription's own `reset` frame IS the first screen.

import { useEffect, useState } from 'react'
import { useWsHub } from './useWsHub'
import type { WsTaskOutput } from '../ws-types'

/** Characters the client keeps on screen. The ring retains 256 KiB of raw
 *  bytes and a snapshot may carry up to 128 KiB; half of that as UTF-16 chars
 *  keeps a wide tail legible without letting a chatty command grow the DOM. */
const OUTPUT_CHAR_CAP = 128 * 1024

/** Marker inserted where the server dropped bytes: the ring overflowed below
 *  the client's cursor, or a burst was coalesced out of the frame. */
const LOSSY_MARK = '\n…[earlier output dropped]…\n'

function appendCapped(prev: string): string {
  if (prev.length <= OUTPUT_CHAR_CAP) return prev
  return LOSSY_MARK + prev.slice(prev.length - OUTPUT_CHAR_CAP)
}

export interface TaskOutputState {
  text: string
  /** False once the run's final item arrived. The text stays on screen. */
  live: boolean
  lossy: boolean
  error: string | null
}

const EMPTY: TaskOutputState = { text: '', live: true, lossy: false, error: null }

/** Fold one `task-output` item into the tail. Pure so the wire contract
 *  (replace on reset, append otherwise, gap marker, end on closed, bounded
 *  length) is testable without a socket. */
export function applyTaskOutputFrame(
  prev: TaskOutputState,
  delta: Pick<WsTaskOutput, 'reset' | 'lossy' | 'closed' | 'chunks'>,
): TaskOutputState {
  let text = delta.reset ? '' : prev.text
  if (!delta.reset && delta.lossy) text += LOSSY_MARK
  for (const chunk of delta.chunks) text += chunk.text
  return {
    text: appendCapped(text),
    live: delta.closed ? false : prev.live,
    lossy: prev.lossy || delta.lossy === true,
    error: null,
  }
}

export function useTaskOutputStore(
  sessionId: string,
  taskId: string,
  enabled = true,
): TaskOutputState {
  const hub = useWsHub()
  const [state, setState] = useState<TaskOutputState>(EMPTY)

  useEffect(() => {
    if (!enabled) return
    // No manual reset: the server's first item is always a `reset` snapshot,
    // which replaces whatever this state held (and this component only mounts
    // for the row currently expanded).
    let disposed = false
    const removeListener = hub.addSessionListener(sessionId, (frame) => {
      if (disposed) return
      if (frame.kind === 'error') {
        setState((prev) => ({ ...prev, error: (frame as { message?: string }).message ?? 'task output unavailable' }))
        return
      }
      if (frame.kind !== 'task-output') return
      const f = frame as WsTaskOutput
      if (f.taskId !== taskId) return
      setState((prev) => applyTaskOutputFrame(prev, f))
    })
    const releaseChannel = hub.subscribeTaskOutput(sessionId, taskId)
    return () => {
      disposed = true
      removeListener()
      releaseChannel()
    }
  }, [hub, sessionId, taskId, enabled])

  return state
}
