//
// Live tail body of one background shell / monitor run inside the Tasks
// panel. Mounted only while a row's output fold is open, and only for a run
// with a byte lane (`shell` / `monitor` on the native provider) — the
// subscription itself lives in `useTaskOutputStore`.
//
// Rendering stays deliberately plain: a monospace pre, a live dot, and a note
// when the server dropped bytes. Colour comes from the theme tokens so the
// tail reads as terminal output without hardcoding a palette.

import { useTaskOutputStore } from '../hooks/useTaskOutputStore'

export function TaskLiveOutput({
  sessionId,
  taskId,
  enabled,
}: {
  sessionId: string
  taskId: string
  /** False when the panel is hidden — unmounts the subscription without
   *  losing the row's expand state. */
  enabled: boolean
}) {
  const { text, live, lossy, error } = useTaskOutputStore(sessionId, taskId, enabled)
  if (error) return <div className="task-output-note task-output-error">{error}</div>
  if (text === '') {
    return <div className="task-output-note">{live ? 'Waiting for output…' : 'No output was captured.'}</div>
  }
  return (
    <div className="task-output">
    <pre className="task-output-text">{text}</pre>
      {live && (
        <span className="task-output-live" aria-label="Streaming">
          live
        </span>
      )}
      {lossy && <div className="task-output-note">Earlier output was dropped to keep the tail bounded.</div>}
    </div>
  )
}
