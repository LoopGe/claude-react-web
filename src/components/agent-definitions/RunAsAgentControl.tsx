// In-session "run a custom agent" delegation control.
//
// Renders a compact modal that lets the user pick an ENABLED custom agent
// plus a task, then enqueues the crafted delegation message through the same
// session send path that the composer uses (`POST /sessions/:id/messages`).
//
// Honesty note baked into the UI: delegation is model-guided — the model
// decides whether/how it invokes the Agent tool. We merely queue a message
// that *asks* it to. The picker therefore only ever needs to satisfy the
// crafted-text contract; correctness of the tool call itself is the model's.

import { useCallback, useMemo, useRef, useState } from 'react'
import { Overlay } from '../Overlay'
import { api } from '../../hooks/useApi'
import { useAgentDefinitions } from '../../hooks/useAgentDefinitions'
import { useAutoHeightTransition } from '../../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../../utils/capped-height-measure'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useMergedRef } from '../../utils/mergedRef'
import { formatError } from '../../utils/format-error'
import { useT } from '../../i18n/useT'

interface Props {
  sessionId: string
  /** Called when the dialog is dismissed or after a successful enqueue. */
  onClose: () => void
}

export function RunAsAgentControl({ sessionId, onClose }: Props) {
  const t = useT('chat')
  const { agents } = useAgentDefinitions()
  const enabled = useMemo(() => agents.filter((a) => a.enabled), [agents])

  const [selected, setSelected] = useState<string>(enabled[0]?.name ?? '')
  const [task, setTask] = useState('')
  const [staleError, setStaleError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // The selected agent may have been enabled when picked but no longer resolve
  // if the list changed under us (toggled off / removed). Surface that inline
  // rather than silently dropping the selection.
  const selectedResolvable = enabled.some((a) => a.name === selected)

  const canRun = !busy && task.trim().length > 0 && selectedResolvable

  // The body grows when the stale/error row mounts or the enabled-agent list
  // changes; tween its height instead of jumping. The measure caps at the card
  // ceiling (pin-independent). The observer watches the content-sized wrapper;
  // the key also drives the tween.
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it the body shows
  // the native 10px scrollbar when the card cap binds on a short viewport.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.modal') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  useAutoHeightTransition(bodyRef, `${staleError ?? ''}|${enabled.length}`, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })

  const close = () => {
    if (busy) return
    onClose()
  }

  const run = async () => {
    if (!canRun) return
    if (!selectedResolvable) {
      setStaleError(t('runAs.stale'))
      return
    }
    const name = selected
    setBusy(true)
    try {
      // Model-facing instruction, not interface copy — never localized.
      const delegationInstruction = `Use the Agent tool with name "${name}" to complete the following task:\n${task}`
      await api.post<unknown>(`/sessions/${sessionId}/messages`, { text: delegationInstruction })
      onClose()
    } catch (e) {
      setStaleError(formatError(e))
      setBusy(false)
    }
  }

  return (
    <Overlay
      variant="modal"
      ariaLabel={t('runAs.aria')}
      onClose={close}
      canCloseOnEscape={() => !busy}
      canCloseOnBackdrop={() => !busy}
    >
      <div className="modal-header">
        <h3>{t('runAs.title')}</h3>
      </div>
      <div className="modal-section" ref={bodyRefMerged}>
        <div className="modal-section-content" ref={bodyContentRef}>
        <div className="runasagent-field">
          <label className="runasagent-label" htmlFor="runasagent-agent">{t('runAs.agent')}</label>
          <select
            id="runasagent-agent"
            className="select"
            value={selected}
            onChange={(e) => {
              setSelected(e.target.value)
              setStaleError(null)
            }}
            disabled={busy || enabled.length === 0}
          >
            {enabled.length === 0 && <option value="">{t('runAs.noAgents')}</option>}
            {enabled.map((a) => (
              <option key={a.name} value={a.name}>{a.name}</option>
            ))}
          </select>
        </div>

        <div className="runasagent-field">
          <label className="runasagent-label" htmlFor="runasagent-task">{t('runAs.task')}</label>
          <textarea
            id="runasagent-task"
            aria-label={t('runAs.task')}
            className="textarea"
            rows={4}
            placeholder={t('runAs.taskPlaceholder')}
            value={task}
            onChange={(e) => {
              setTask(e.target.value)
              setStaleError(null)
            }}
            disabled={busy}
          />
        </div>

        {staleError && <div className="modal-error">{staleError}</div>}

        <p className="hint runasagent-hint">{t('runAs.hint')}</p>
        </div>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn" onClick={close} disabled={busy}>
          {t('action.cancel')}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => { void run() }}
          disabled={!canRun}
        >
          {busy ? t('runAs.running') : t('runAs.run')}
        </button>
      </div>
    </Overlay>
  )
}