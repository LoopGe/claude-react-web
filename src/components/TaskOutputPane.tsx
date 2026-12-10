//
// Output body of one background shell / monitor run inside the Tasks panel.
// Mounted only while a row's output fold is open, and only for a run with a
// byte lane (`shell` / `monitor` on the native provider) — the subscription
// itself lives in `useTaskOutputStore`, and the paging read is what lets the
// pane walk backwards past the live tail into the run's durable spool.
//
// Rendering stays deliberately plain: a monospace pre, an `exit N` chip, a
// live dot, and notes wherever the view had to stop (pruned head, render cap,
// write error, a refused live channel). Colour comes from theme tokens so the
// text reads as terminal output without hardcoding a palette.
//

import { renderTaskOutput, useTaskOutputStore } from '../hooks/useTaskOutputStore'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useT } from '../i18n/useT'

export function TaskOutputPane({
  sessionId,
  taskId,
  exitCode,
  enabled,
}: {
  sessionId: string
  taskId: string
  /** Terminal process exit code (`TaskRecordUi.exitCode`); absent while the
   *  run is live and wherever no code exists (monitor, signal kill). */
  exitCode?: number
  /** False when the panel is hidden — unmounts the subscription without
   *  losing the row's expand state. */
  enabled: boolean
}) {
  const t = useT('tasks')
  const { state, loadEarlier } = useTaskOutputStore(sessionId, taskId, enabled)
  const setOutputOs = useOverlayScrollbar({ autoHide: 'leave' })
  const text = renderTaskOutput(state.chunks)
  // `headAt > 0` is the only truthful "there may be more" signal the pane has:
  // byte 0 means the window already reaches the run's first byte.
  const canLoadEarlier = state.headAt > 0 && !state.exhausted && !state.capReached
  // A refused live channel states WHY: a dormant session, a provider without
  // a byte lane, or a run record the restarted process no longer holds.
  const unavailableText = state.channelDown
    ? t(state.channelReason === 'session-dormant'
      ? 'output.unavailableDormant'
      : state.channelReason === 'unsupported'
        ? 'output.unavailableUnsupported'
        : 'output.unavailableRestarted')
    : null
  return (
    <div className="task-output-pane">
      <div className="task-output-head">
        {exitCode != null && (
          <span className="task-output-exit" data-exit={exitCode === 0 ? 'ok' : 'failed'}>
            {t('output.exit', { code: exitCode })}
          </span>
        )}
        <div className="task-output-head-tools">
          {state.live && (
            <span className="task-output-live" aria-label={t('output.streamingAria')}>
              {t('output.live')}
            </span>
          )}
          {canLoadEarlier && (
            <button
              type="button"
              className="task-output-earlier"
              disabled={state.loadingEarlier}
              onClick={loadEarlier}
            >
              {state.loadingEarlier ? t('state.loading') : t('output.loadEarlier')}
            </button>
          )}
        </div>
      </div>
      {state.resultText !== null ? (
        <div className="task-output" ref={setOutputOs}>
          <pre className="task-output-text">{state.resultText}</pre>
        </div>
      ) : state.chunks.length === 0 ? (
        <div className="task-output-note">
          {state.channelDown && state.source !== 'spool' && unavailableText
            ? unavailableText
            : state.live ? t('output.waiting') : t('output.none')}
        </div>
      ) : (
        <div className="task-output" ref={setOutputOs}>
          <pre className="task-output-text">{text}</pre>
        </div>
      )}
      {state.channelDown && state.source === 'spool' && state.chunks.length > 0 && (
        <div className="task-output-note">{t('output.spoolFallback')}</div>
      )}
      {state.channelDown && state.source === 'result' && (
        <div className="task-output-note">{t('output.resultFallback')}</div>
      )}
      {state.truncatedHead && (
        <div className="task-output-note">{t('output.headDropped')}</div>
      )}
      {state.pruned && state.exhausted && (
        <div className="task-output-note">{t('output.pruned')}</div>
      )}
      {state.capReached && (
        <div className="task-output-note">{t('output.capReached')}</div>
      )}
      {state.error && <div className="task-output-note task-output-error">{state.error}</div>}
    </div>
  )
}
