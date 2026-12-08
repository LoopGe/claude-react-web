// App-level one-shot structured-output dialog (SDK Options.outputFormat /
// JSON-schema). Enter a prompt + JSON-schema, run a fresh headless query, and
// read back the parsed JSON. Unlike the per-session overlays this is
// session-agnostic — no session id, no WS, no persistence.

import { useCallback, useRef, useState } from 'react'
import { Overlay } from './Overlay'
import { formatJson } from '../utils/format'
import { useCopy } from '../hooks/useCopy'
import { useStructuredRun } from '../hooks/useStructuredRun'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { IconX } from './icons/ToolIcons'
import type { StructuredPermissionMode, StructuredRunRequest, StructuredRunResult } from '../../shared/structured'
import { formatError } from '../utils/format-error'
import { useT, type TFunction } from '../i18n/useT'
import type { StructuredKey } from '../../shared/i18n/dictionaries/en/structured'

const DEFAULT_SCHEMA = JSON.stringify(
  { type: 'object', properties: { result: { type: 'string' } } },
  null,
  2,
)

const PERMISSION_MODES: { value: StructuredPermissionMode; key: StructuredKey }[] = [
  { value: 'default', key: 'mode.default' },
  { value: 'acceptEdits', key: 'mode.acceptEdits' },
  { value: 'dontAsk', key: 'mode.dontAsk' },
  { value: 'auto', key: 'mode.auto' },
  { value: 'bypassPermissions', key: 'mode.bypass' },
]

function errorMessage(
  sub: StructuredRunResult['errorSubtype'] | undefined,
  errors: string[] | undefined,
  t: TFunction<'structured'>,
): string {
  if (errors && errors.length > 0) return errors.join('; ')
  switch (sub) {
    case 'error_max_structured_output_retries':
      return t('error.retries')
    case 'error_max_turns':
      return t('error.maxTurns')
    case 'error_during_execution':
    default:
      return t('error.execution')
  }
}

export function StructuredPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT('structured')
  const { running, result, error, run, cancel, reset } = useStructuredRun()

  const [prompt, setPrompt] = useState('')
  const [schemaText, setSchemaText] = useState(DEFAULT_SCHEMA)
  const [schemaError, setSchemaError] = useState<string | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [model, setModel] = useState('')
  const [cwd, setCwd] = useState('')
  const [maxTurns, setMaxTurns] = useState('')
  const [permissionMode, setPermissionMode] = useState<StructuredPermissionMode>('default')
  const { copied, copy } = useCopy()

  // Native is the only provider and has no cost model (runStructured 501s on
  // maxBudgetUsd), so the panel has no budget field and never sends one.

  // The dialog's two scrollers change height as content mounts/unmounts: the
  // form body grows on "Show advanced" and on a schema-error row, and the result
  // section grows from "Running…" to the parsed JSON / error. Tween each instead
  // of jumping. The measure caps at the card ceiling (pin-independent) so a short
  // dialog does not overshoot and snap; the observer watches a content-sized
  // wrapper inside each scroller, and the key drives the discrete swaps.
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const resultContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it the form body
  // (advanced options open) and the result section show the native 10px
  // scrollbar instead of the project's floating thumb. The result JSON pre is
  // its own two-axis scroller (max-height 320px, white-space: pre).
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const setResultOs = useOverlayScrollbar({ autoHide: 'leave' })
  const resultRefMerged = useMergedRef(resultRef, setResultOs)
  const setJsonOs = useOverlayScrollbar({ orientation: 'both', autoHide: 'leave' })
  const measureBodyHeight = useCallback(() => {
    const box = bodyRef.current
    const content = bodyContentRef.current
    const card = box?.closest('.modal') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [])
  const measureResultHeight = useCallback(() => {
    const box = resultRef.current
    const content = resultContentRef.current
    const card = box?.closest('.modal') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [])
  // The result section mounting flex-squeezes this body under a capped card, so
  // its presence is part of the key — otherwise the body's baseline goes stale
  // and the next body tween starts from a too-tall pin.
  useAutoHeightTransition(bodyRef, `${showAdvanced}|${schemaError != null}|${result != null}|${error != null}|${running}`, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })
  useAutoHeightTransition(resultRef, `${running}|${error ?? ''}|${result ? String(result.ok) : ''}`, {
    measureTargetHeight: measureResultHeight,
    observe: resultContentRef,
  })

  const close = () => {
    if (running) cancel()
    reset()
    onClose()
  }

  const submit = async () => {
    if (running) return
    let schema: Record<string, unknown>
    try {
      schema = JSON.parse(schemaText)
      if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
        throw new Error(t('schema.mustBeObject'))
      }
    } catch (err) {
      setSchemaError(formatError(err))
      return
    }
    setSchemaError(null)
    const req: StructuredRunRequest = { prompt: prompt.trim(), schema }
    if (model.trim()) req.model = model.trim()
    if (cwd.trim()) req.cwd = cwd.trim()
    if (maxTurns.trim()) {
      const n = Number(maxTurns)
      if (Number.isFinite(n) && n > 0) req.maxTurns = n
    }
    req.permissionMode = permissionMode
    await run(req)
  }

  const handleCopy = () => {
    if (!result?.structuredOutput) return
    void copy(() => formatJson(result.structuredOutput))
  }

  return (
    <Overlay
      open={open}
      onClose={close}
      variant="modal"
      ariaLabel={t('dialog.title')}
      cardClassName="structured-panel"
      cardStyle={{ width: 720, maxWidth: '92vw' }}
    >
      <div className="modal-header">
        <h3>{t('dialog.title')}</h3>
        <button className="btn btn-icon-sm" onClick={close} aria-label={t('action.close')}>
          <IconX />
        </button>
      </div>

      <div className="modal-section structured-body" ref={bodyRefMerged}>
        <div className="structured-body-content" ref={bodyContentRef}>
        <label className="field-label">{t('prompt.label')}</label>
        <textarea
          className="textarea"
          rows={3}
          placeholder={t('prompt.placeholder')}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          disabled={running}
        />

        <div className="structured-subrow">
          <label className="field-label">{t('schema.label')}</label>
        </div>
        <textarea
          className="textarea structured-schema"
          rows={8}
          spellCheck={false}
          value={schemaText}
          onChange={(e) => {
            setSchemaText(e.target.value)
            setSchemaError(null)
          }}
          disabled={running}
        />
        {schemaError && <div className="field-error">{schemaError}</div>}

        <button className="btn btn-sm" onClick={() => setShowAdvanced((s) => !s)}>
          {showAdvanced ? t('advanced.hide') : t('advanced.show')}
        </button>

        {showAdvanced && (
          <div className="structured-advanced">
            <div className="structured-grid">
              <label className="field-label">
                {t('field.model')}
                <input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder={t('field.defaultPlaceholder')} disabled={running} />
              </label>
              <label className="field-label">
                {t('field.cwd')}
                <input className="input" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder={t('field.defaultPlaceholder')} disabled={running} />
              </label>
              <label className="field-label">
                {t('field.maxTurns')}
                <input className="input" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} placeholder={t('field.unsetPlaceholder')} disabled={running} />
              </label>
            </div>
            <label className="field-label">
              {t('mode.label')}
              <select className="select" value={permissionMode} onChange={(e) => setPermissionMode(e.target.value as StructuredPermissionMode)} disabled={running}>
                {PERMISSION_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{t(m.key)}</option>
                ))}
              </select>
            </label>
          </div>
        )}
        </div>
      </div>

      {(result || error || running) && (
        <div className="modal-section structured-result" ref={resultRefMerged}>
          <div className="structured-result-content" ref={resultContentRef}>
          {error && <div className="field-error">{error}</div>}
          {result && !result.ok && (
            <div className="field-error">{errorMessage(result.errorSubtype, result.errors, t)}</div>
          )}
          {result && result.ok && (
            <>
              <div className="structured-subrow">
                <label className="field-label">{t('result.label')}</label>
                <button className="btn btn-sm" onClick={handleCopy} disabled={!result.structuredOutput}>
                  {copied ? t('result.copied') : t('action.copy')}
                </button>
              </div>
              <pre className="code-block structured-json" ref={setJsonOs}>{result.structuredOutput !== undefined ? formatJson(result.structuredOutput) : result.rawText ?? t('result.noOutput')}</pre>
              <div className="hint structured-meta">
                {typeof result.numTurns === 'number' && t('result.turns', { count: result.numTurns })}
                {typeof result.totalCostUsd === 'number' && ` · ${t('result.cost', { cost: result.totalCostUsd.toFixed(4) })}`}
              </div>
            </>
          )}
          {running && <div className="hint">{t('run.running')}</div>}
          </div>
        </div>
      )}

      <div className="modal-footer">
        <span className="modal-footer-actions">
          {running ? (
            <button className="btn btn-danger" onClick={cancel}>{t('action.cancel')}</button>
          ) : (
            <>
              <button className="btn" onClick={close}>{t('action.close')}</button>
              <button className="btn btn-primary" onClick={submit} disabled={!prompt.trim()}>{t('run.run')}</button>
            </>
          )}
        </span>
      </div>
    </Overlay>
  )
}