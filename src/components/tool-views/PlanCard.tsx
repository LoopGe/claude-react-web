// Bespoke card for SubmitPlan (the plan PROPOSAL; the retired ExitPlanMode is
// accepted as a legacy alias) — has its own
// pending/approved/rejected lifecycle that doesn't map onto the generic
// ToolCard running/success/error model, so it renders standalone rather
// than through TOOL_VIEWS.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { Markdown } from '../Markdown'
import { usePlanStatus, usePlanContent, usePlanAnnotations } from '../../hooks/usePlanStatus'
import { PlanAnnotationPins } from '../PlanAnnotations'
import { usePlanAnnotationPins, type PlanAnnotationMark } from '../../hooks/usePlanAnnotationPins'
import { PlanAnnotationViewPopover } from '../PlanAnnotationPopover'
import type { AnchorRect } from '../AnchoredPopover'
import { useReopenQuestion } from '../../hooks/useReopenQuestion'
import { AnimatedDetails } from '../AnimatedCollapse'
import { ToolTile } from '../ToolCard'
import { IconChevronDown, IconClipboardList } from '../icons/ToolIcons'
import { truncate } from '../../utils/text'
import { useT } from '../../i18n/useT'

/**
 * Plan card. Renders the proposed plan as markdown so headings, lists,
 * and code blocks come through readably — it's almost always
 * multi-paragraph prose with bullets, and the default tool_use JSON dump
 * is unreadable for that. `allowedPrompts` (the prompt-permission
 * rules the SDK proposes when approving) gets a small chip row.
 *
 * Only `SubmitPlan` (and the retired `ExitPlanMode` seen in historical
 * transcripts) routes here. `EnterPlanMode` was the retired entry signal and
 * renders as EnterPlanModeMarker.
 *
 * Wrapped in <details> so long plans (the common case) collapse by
 * default once they've been resolved. Pending plans auto-expand —
 * that's the moment the user most wants to read them.
 */
export const PlanCard = memo(function PlanCard({
  input,
  toolUseId,
}: {
  input?: Record<string, unknown>
  toolUseId?: string
}) {
  const plan = typeof input?.plan === 'string' ? input.plan : null
  const fallback =
    typeof input?.content === 'string'
      ? input.content
      : typeof input?.markdown === 'string'
        ? (input.markdown as string)
        : null
  // The CLI injects plan content from disk into the tool_result output
  // (not the tool_use input).  Fall back to the planContent map populated
  // from tool_results by the session-store reducer.
  const resultPlan = usePlanContent(toolUseId)
  const body = plan ?? fallback ?? resultPlan
  const allowedPrompts = Array.isArray(input?.allowedPrompts)
    ? (input.allowedPrompts as Array<{ tool?: string; prompt?: string }>)
    : []

  const status = usePlanStatus(toolUseId)
  const t = useT('transcript')
  const { minimizedPlanToolUseIds, onReopenPlan } = useReopenQuestion()

  // Reviewer annotations saved with this plan's decision (session meta):
  // numbered gutter pins + quote highlights, read-only comment popover.
  const reviewAnnotations = usePlanAnnotations(toolUseId)
  const annotations = useMemo<PlanAnnotationMark[]>(
    () =>
      (reviewAnnotations ?? []).map((a, i) => ({
        id: `${toolUseId ?? 'plan'}:${i}`,
        blockIndex: a.blockIndex,
        quote: a.quote,
      })),
    [reviewAnnotations, toolUseId],
  )
  const bodyRef = useRef<HTMLDivElement>(null)
  const pins = usePlanAnnotationPins(bodyRef, body ?? '', annotations)
  const popoverTriggerRef = useRef<HTMLElement | null>(null)
  const [openAnnotation, setOpenAnnotation] = useState<
    { id: string; quote: string; comment: string; anchor: AnchorRect } | null
  >(null)
  const openPin = useCallback((id: string, anchor: AnchorRect, trigger: HTMLElement) => {
    const index = annotations.findIndex((a) => a.id === id)
    const saved = index >= 0 ? reviewAnnotations?.[index] : undefined
    if (saved === undefined) return
    if (openAnnotation?.id === id) {
      popoverTriggerRef.current = null
      setOpenAnnotation(null)
      return
    }
    popoverTriggerRef.current = trigger
    setOpenAnnotation({ id, quote: saved.quote, comment: saved.comment, anchor })
  }, [annotations, openAnnotation, reviewAnnotations])
  const closeAnnotation = useCallback(() => {
    popoverTriggerRef.current = null
    setOpenAnnotation(null)
  }, [])
  const isMinimized = status === 'pending' && !!toolUseId && minimizedPlanToolUseIds.has(toolUseId)
  const statusLabel =
    status === 'approved'
      ? t('plan.statusApproved')
      : status === 'revising'
        ? t('plan.statusRevisionRequested')
        : status === 'dismissed'
          ? t('plan.statusDismissed')
          : t('plan.statusPendingReview')
  const statusTitle =
    status === 'approved'
      ? t('plan.titleApproved')
      : status === 'revising'
        ? t('plan.titleRevising')
        : status === 'dismissed'
          ? t('plan.titleDismissed')
          : t('plan.titlePending')
  // Pending plans auto-expand (the user wants to read them right now);
  // resolved plans collapse to a one-line summary by default to keep
  // the transcript scannable. `key` forces a remount when status flips
  // so the <details> open attribute re-applies.
  const defaultOpen = status === 'pending'
  const previewLine = body
    ? (body.split('\n').map((line) => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '')
    : ''
  const subtitle = truncate(previewLine, 90)
    || (status === 'pending' ? t('plan.waiting') : t('plan.notEchoed'))

  return (
    <AnimatedDetails
      key={status}
      className={`plan-card-collapsible decision-card tool-card ${status}${isMinimized ? ' plan-card-minimized' : ''}`}
      defaultOpen={defaultOpen}
      summary={(
        <div className="plan-card-header decision-card-header file-card-main">
          <span className="tool-card-icon" aria-hidden>
            <ToolTile tone="warn"><IconClipboardList /></ToolTile>
          </span>
          <span className="file-card-text">
            <span className="plan-card-title decision-card-title file-card-name">{t('plan.proposal')}</span>
            <span className="file-card-sub">{subtitle}</span>
          </span>
          <span className="tool-card-actions">
            <span className={`pill plan-card-status decision-card-status ${status}`} title={statusTitle}>
              {statusLabel}
            </span>
            {isMinimized && toolUseId && (
              <button
                type="button"
                className="plan-card-reopen"
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  onReopenPlan(toolUseId)
                }}
              >
                {t('plan.review')}
              </button>
            )}
            <span className="plan-card-chevron decision-card-chevron" aria-hidden>
              <IconChevronDown size={14} />
            </span>
          </span>
        </div>
      )}
    >
      <div
        className={`plan-card-body${annotations.length > 0 ? ' plan-card-annotatable' : ''}`}
        ref={bodyRef}
      >
        {body ? <Markdown text={body} /> : (
          <div className="plan-card-empty">
            {status === 'pending'
              ? t('plan.waiting')
              : t('plan.notEchoed')}
          </div>
        )}
        {annotations.length > 0 && <PlanAnnotationPins pins={pins} onActivate={openPin} />}
      </div>
      {allowedPrompts.length > 0 && (
        <div className="plan-card-allowed">
          <div className="plan-card-allowed-label">
            {t('plan.onApproval')}
          </div>
          <ul className="plan-card-allowed-list">
            {allowedPrompts.map((p, i) => (
              <li key={i} className="plan-card-allowed-item">
                <code>{p.tool ?? t('tool.fallbackName')}</code> · {p.prompt ?? t('plan.noDescription')}
              </li>
            ))}
          </ul>
        </div>
      )}
      {openAnnotation !== null && (
        <PlanAnnotationViewPopover
          key={openAnnotation.id}
          quote={openAnnotation.quote}
          comment={openAnnotation.comment}
          anchor={openAnnotation.anchor}
          triggerRef={popoverTriggerRef}
          onClose={closeAnnotation}
        />
      )}
    </AnimatedDetails>
  )
})
