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

  const headline = request.title ?? `The assistant wants to use ${request.toolName}`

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
      ariaLabel="Tool permission required"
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
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span aria-hidden style={{ display: 'inline-flex' }}><IconLock size={16} /></span>
          Tool permission required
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
              label={`MCP server: ${request.mcpServer.name} (${request.mcpServer.source})`}
              side="top"
            >
              <div className="perm-sub">
                via {request.mcpServer.name}
                {request.mcpServer.source === 'sdk' ? ' (in-process)' : ` (${request.mcpServer.source})`}
              </div>
            </HoverHint>
          )}
          <InputPreview input={request.input} />

          <button
            type="button"
            className="perm-raw-toggle"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? 'Hide raw input' : 'Show raw input'}
          </button>
          {showRaw && (
            <pre className="perm-raw">{JSON.stringify(request.input, null, 2)}</pre>
          )}
        </div>
      </div>

      <div className="modal-footer" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
        {request.suppressAlwaysAllowRule === true && (
          <span className="hint" style={{ textAlign: 'center' }}>
            A session-wide allow isn&apos;t offered for this request.
          </span>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            className="btn btn-primary"
            onClick={() => click({ behavior: 'allow', persistForSession: false })}
            disabled={busy}
            style={{ flex: 1 }}
          >
            Allow once
          </button>
          {hasSuggestions && (
            <HoverHint
              label="Apply the SDK's suggested allow rule for the rest of this session"
              side="top"
            >
              <button
                className="btn"
                onClick={() => click({ behavior: 'allow', persistForSession: true })}
                disabled={busy}
                style={{ flex: 1 }}
              >
                Allow for session
              </button>
            </HoverHint>
          )}
          <button
            ref={denyRef}
            className="btn btn-danger"
            onClick={() => click({ behavior: 'deny' })}
            disabled={busy}
            style={{ flex: 1 }}
          >
            Deny
          </button>
        </div>
        <span className="hint" style={{ textAlign: 'center' }}>
          Deny returns a message to the model — it keeps thinking, but won&apos;t execute this tool.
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
 */
function InputPreview({ input }: { input: Record<string, unknown> }) {
  const rows: { label: string; value: string }[] = []
  const pick = (key: string, label: string) => {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) rows.push({ label, value: v })
  }
  pick('command', 'Command')
  pick('file_path', 'File')
  pick('path', 'Path')
  pick('url', 'URL')
  pick('pattern', 'Pattern')
  pick('description', 'Why')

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
