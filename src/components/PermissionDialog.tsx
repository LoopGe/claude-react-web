// Tool permission request modal.
//
// Rendered by <Chat /> when a session has any pending PermissionRequest.
// Shows the topmost pending request; if multiple are queued, the dialog
// re-renders once the user decides the current one.
//
// All session-level "always allow" decisions ride on the SDK-provided
// `suggestions` array — we just forward the request with
// persistForSession=true and let the server promote every suggestion's
// destination to 'session'. No suggestions? We hide the always button.
//
// Plan proposals are NOT here: they are a separate `plan-review` pending kind
// rendered by <PlanReviewDialog />. This dialog only handles tool permissions.

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { PermissionRequest } from '../types'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { useT } from '../i18n/useT'
import { Overlay } from './Overlay'
import { HoverHint } from './HoverHint'
import { IconLock } from './icons/ToolIcons'

/** Narrowed to the permission variant of the union. The question variant
 *  is rendered by `<QuestionDialog />`; plan reviews by `<PlanReviewDialog />`. */
type PermissionRequestPermission = Extract<PermissionRequest, { kind: 'permission' }>

interface Props {
  open?: boolean
  request: PermissionRequestPermission
  onDecide: (
    decision:
      | { behavior: 'allow'; persistForSession: boolean }
      | { behavior: 'deny'; message?: string; interrupt?: boolean },
  ) => void
}

export const PermissionDialog = memo(function PermissionDialog({ open = true, request, onDecide }: Props) {
  const t = useT('permission')
  const [showRaw, setShowRaw] = useState(false)
  const [busy, setBusy] = useState(false)
  // Ref provides a synchronous guard so that rapid double-clicks
  // can't slip through before React commits the state update.
  const busyRef = useRef(false)
  // Scroll region for the permission body. Same overlay scrollbar every other
  // dialog/panel uses.
  const setModalSectionOs = useOverlayScrollbar({ autoHide: 'leave' })
  // Height-animation box: the section (.modal-section) is the flex-fill, capped
  // scroll body; a content-sized wrapper inside it is the observer target.
  const sectionRef = useRef<HTMLDivElement>(null)
  const sectionContentRef = useRef<HTMLDivElement>(null)
  const sectionRefMerged = useMergedRef(sectionRef, setModalSectionOs)

  // `suppressAlwaysAllowRule` means the SDK's suggested rule would grant more
  // than this ask's own action — never offer the persistent session-wide allow.
  const hasSuggestions =
    Array.isArray(request.suggestions) &&
    request.suggestions.length > 0 &&
    request.suppressAlwaysAllowRule !== true
  // `defaultToNo` — the ask must not be approvable by a single stray keystroke:
  // open on the decline option.
  const defaultToNo = request.defaultToNo === true
  const denyRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (defaultToNo) denyRef.current?.focus()
  }, [defaultToNo, request.id])

  const click = (
    d:
      | { behavior: 'allow'; persistForSession: boolean }
      | { behavior: 'deny'; message?: string; interrupt?: boolean },
  ) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    onDecide(d)
  }

  // Escape is a soft deny (the model re-plans). The Overlay routes Esc here
  // via escapeBehavior="custom" (onEscape), gated by canCloseOnEscape which
  // swallows while busy (click also re-guards).
  const handleEscape = () => click({ behavior: 'deny' })

  // Bash carries a model-authored `description` (a bare verb phrase, in the
  // user's language) — the ask becomes "Allow the assistant to <that>?",
  // instead of the generic tool headline. Scoped to Bash on purpose: other
  // tools' `description` inputs (Agent/Task) and MCP inputs mean other things.
  const bashIntent =
    request.toolName === 'Bash' && typeof request.input.description === 'string'
      ? request.input.description.trim()
      : ''
  const intentLine = bashIntent !== '' ? t('headline.intent', { description: bashIntent }) : undefined
  const headline = request.title ?? intentLine ?? t('headline.default', { tool: request.toolName })
  const intentConsumed = intentLine !== undefined && request.title === undefined

  const measureSectionHeight = useCallback(() => {
    const section = sectionRef.current
    const content = sectionContentRef.current
    const card = section?.closest('.perm-card') as HTMLElement | null
    if (!section || !content || !card) return null
    return measureCappedContentHeight(section, content, card)
  }, [])
  useAutoHeightTransition(
    sectionRef,
    `${request.id}|${showRaw}`,
    { measureTargetHeight: measureSectionHeight, observe: sectionContentRef },
  )

  return (
    <Overlay
      variant="perm"
      ariaLabel={t('header.title')}
      open={open}
      onClose={handleEscape}
      backdropDismiss={false}
      escapeBehavior="custom"
      onEscape={handleEscape}
      canCloseOnEscape={() => !busyRef.current}
      focusEscapeSelector=".chat-panel"
      trapRefTarget="backdrop"
    >
      <div className="modal-header">
        <h3 className="u-flex u-items-center u-gap-2-5">
          <span aria-hidden className="u-inline-flex"><IconLock size={16} /></span>
          {t('header.title')}
        </h3>
      </div>

      <div className="modal-section" ref={sectionRefMerged}>
        <div className="modal-section-content" ref={sectionContentRef} role="presentation">
          <div className="perm-headline">{headline}</div>
          {request.description && <div className="perm-sub">{request.description}</div>}

          <div className="perm-summary">
            <span className="pill perm-badge">{request.displayName ?? request.toolName}</span>
          </div>
          {request.mcpServer && (
            // SDK 0.3.274 provenance: trust the SOURCE, not the name.
            <HoverHint
              label={t('mcp.serverLabel', { name: request.mcpServer.name, source: request.mcpServer.source })}
              side="top"
            >
              <div className="perm-sub">
                {request.mcpServer.source === 'sdk'
                  ? t('mcp.viaInProcess', { name: request.mcpServer.name })
                  : t('mcp.via', { name: request.mcpServer.name, source: request.mcpServer.source })}
              </div>
            </HoverHint>
          )}
          {request.sandboxEscalation && (
            <div className="perm-escalation" role="note">
              <div className="perm-escalation-title">{t('escalation.title')}</div>
              <div className="perm-escalation-reason">
                <span className="perm-escalation-label">{t('escalation.reason')}</span>{' '}
                {request.sandboxEscalation.justification}
              </div>
              <div className="perm-escalation-note">{t('escalation.note')}</div>
            </div>
          )}
          <InputPreview input={request.input} descriptionConsumed={intentConsumed} />

          <button
            type="button"
            className="perm-raw-toggle"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? t('raw.hide') : t('raw.show')}
          </button>
          {showRaw && (
            <pre className="perm-raw">{JSON.stringify(request.input, null, 2)}</pre>
          )}
        </div>
      </div>

      <div className="modal-footer u-col u-items-stretch u-gap-2">
        {request.suppressAlwaysAllowRule === true && (
          <span className="hint u-text-center">
            {t('suppress.alwaysAllow')}
          </span>
        )}
        <div className="u-flex u-gap-2 u-wrap">
          <button
            className="btn btn-primary u-grow"
            onClick={() => click({ behavior: 'allow', persistForSession: false })}
            disabled={busy}
          >
            {t('allow.once')}
          </button>
          {hasSuggestions && (
            <HoverHint label={t('allow.sessionHint')} side="top">
              <button
                className="btn u-grow"
                onClick={() => click({ behavior: 'allow', persistForSession: true })}
                disabled={busy}
              >
                {t('allow.session')}
              </button>
            </HoverHint>
          )}
          <button
            ref={denyRef}
            className="btn btn-danger u-grow"
            onClick={() => click({ behavior: 'deny' })}
            disabled={busy}
          >
            {t('deny.label')}
          </button>
        </div>
        <span className="hint u-text-center">
          {t('deny.hint')}
        </span>
      </div>
    </Overlay>
  )
})

/**
 * Quick preview for common tool shapes. We pick out the obvious fields
 * (Bash.command, Read.file_path, Edit.file_path, etc.) and fall back to
 * showing nothing when the input is opaque — the "Show raw input" button
 * is always available below.
 *
 * `descriptionConsumed` drops the `description` row when the headline already
 * rendered that same value as the ask itself.
 */
function InputPreview({ input, descriptionConsumed }: { input: Record<string, unknown>; descriptionConsumed: boolean }) {
  const t = useT('permission')
  const rows: { label: string; value: string }[] = []
  const pick = (key: string, label: string) => {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) rows.push({ label, value: v })
  }
  pick('command', t('preview.command'))
  pick('file_path', t('preview.file'))
  pick('path', t('preview.path'))
  pick('url', t('preview.url'))
  pick('pattern', t('preview.pattern'))
  if (!descriptionConsumed) pick('description', t('preview.why'))

  if (!rows.length) return null
  return (
    <div className="perm-preview">
      {rows.map((r) => (
        <div key={r.label} className="perm-row">
          <div className="perm-row-label">{r.label}</div>
          <div className="perm-row-value">{r.value}</div>
        </div>
      ))}
    </div>
  )
}
