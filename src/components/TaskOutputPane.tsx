//
// Output body of one background shell / monitor run inside the Tasks panel.
// Mounted only on the task's detail page, and only for a run with a byte lane
// (`shell` / `monitor` on the native provider) — the subscription itself lives
// in `useTaskOutputStore`, and the paging read is what lets the pane walk
// backwards past the live tail into the run's durable spool.
//
// Rendering stays deliberately plain: a monospace pre fed through the shared
// AnsiText renderer, an `exit N` chip, a live dot, and notes wherever the view
// had to stop (pruned head, render cap, write error, a refused live channel).
// Colour comes from theme tokens so the text reads as terminal output without
// hardcoding a palette.
//

import { renderTaskOutput, useTaskOutputStore } from '../hooks/useTaskOutputStore'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useCopy } from '../hooks/useCopy'
import { useT } from '../i18n/useT'
import { AnsiText } from './AnsiText'
import { stripAnsi } from '../utils/ansi'
import { IconCopy } from './icons/ToolIcons'

export function TaskOutputPane({
  sessionId,
  taskId,
  exitCode,
  enabled,
  settled = false,
  fallbackResult,
}: {
  sessionId: string
  taskId: string
  /** Terminal process exit code (`TaskRecordUi.exitCode`); absent while the
   *  run is live and wherever no code exists (monitor, signal kill). */
  exitCode?: number
  /** False when the panel is hidden — unmounts the subscription without
   *  losing the row's expand state. */
  enabled: boolean
  /** The task record itself is terminal. A live channel that never emits a
   *  reset (a saved run from an earlier process) must not leave the pane
   *  claiming "live / waiting"; `fallbackResult` is the saved truth then. */
  settled?: boolean
  /** The capped model-facing result — shown only when a settled run has no
   *  live window and no result-fallback body of its own. */
  fallbackResult?: string
}) {
  const t = useT('tasks')
  const { state, loadEarlier } = useTaskOutputStore(sessionId, taskId, enabled)
  const setOutputOs = useOverlayScrollbar({ autoHide: 'leave' })
  const { copied, copy } = useCopy()
  const text = renderTaskOutput(state.chunks)
  const savedFallback = settled && !state.channelDown && state.chunks.length === 0 && state.resultText === null
    ? (fallbackResult ?? '')
    : ''
  const bodyText = state.resultText ?? (text || savedFallback)
  const usingSavedFallback = savedFallback.length > 0 && bodyText === savedFallback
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
          {state.live && !settled && (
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
          {bodyText && (
            <button
              type="button"
              className={`icon-btn${copied ? ' copied' : ''}`}
              aria-label={copied ? t('action.copiedConfirmation') : t('row.copyOutput')}
              title={copied ? t('action.copiedConfirmation') : t('row.copyOutput')}
              onClick={() => void copy(() => stripAnsi(bodyText))}
            >
              <IconCopy size={12} aria-hidden />
            </button>
          )}
        </div>
      </div>
      {bodyText ? (
        <div className="task-output" ref={setOutputOs}>
          <pre className="task-output-text"><AnsiText text={bodyText} /></pre>
        </div>
      ) : (
        <div className="task-output-note">
          {state.channelDown && state.source !== 'spool' && unavailableText
            ? unavailableText
            : state.live && !settled ? t('output.waiting') : t('output.none')}
        </div>
      )}
      {usingSavedFallback && (
        <div className="task-output-note">{t('output.savedFallback')}</div>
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
