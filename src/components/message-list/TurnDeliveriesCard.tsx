/**
 * The explicit-delivery cards that close a turn: files the Agent declared
 * through Present. DSH places delivery cards in the turn tail after the
 * closing reply; this component renders them before the action row. The data
 * is already present in the transcript (no fetch), so the card never flashes
 * a placeholder.
 */
import { useCallback, useId, useState } from 'react'
import type { PresentedFile } from '../../../shared/present'
import { useResourceLinkContext } from '../../resources/ResourceLinkContext'
import { useT } from '../../i18n/useT'
import { FileGlyph } from '../FileGlyph'
import { AnimatedCollapse } from '../AnimatedCollapse'
import { splitFilePath } from '../../utils/file-display'
import { openMentionResource } from '../../utils/mention-resource'
import { useTurnDeliveries } from './turn-deliveries-context'

/** Cards visible before the fold (DSH's delivery grid). */
const COLLAPSED_CARDS = 4

function typeLabel(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : ''
}

function DeliveryCard({ file }: { file: PresentedFile }) {
  const t = useT('transcript')
  const link = useResourceLinkContext()
  const { base } = splitFilePath(file.path)
  const name = base || file.path
  const subtitle = file.description ?? (typeLabel(name) || t('deliveries.fileType'))
  const body = (
    <>
      <FileGlyph path={file.path} />
      <span className="delivery-card-text">
        <span className="delivery-card-name">{name}</span>
        <span className="delivery-card-sub">{subtitle}</span>
      </span>
    </>
  )
  return link ? (
    <button
      type="button"
      className="delivery-card"
      aria-label={t('deliveries.previewFile', { name })}
      title={file.path}
      onClick={() => openMentionResource(link.openResource, link.sessionId, link.baseDir, file.path)}
    >
      {body}
    </button>
  ) : (
    <div className="delivery-card" title={file.path}>{body}</div>
  )
}

/** Per-turn delivery cards. Renders nothing without a successful Present. */
export function TurnDeliveriesCard({ resultUuid }: { resultUuid: string }) {
  const t = useT('transcript')
  const files = useTurnDeliveries(resultUuid)
  const [expanded, setExpanded] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const hideRevealed = useCallback(() => { setRevealed(false) }, [])
  const listId = useId()
  if (files.length === 0) return null
  const single = files.length === 1
  const foldable = files.length > COLLAPSED_CARDS
  const visible = foldable ? files.slice(0, COLLAPSED_CARDS) : files
  const extra = foldable ? files.slice(COLLAPSED_CARDS) : []
  const gridClass = `turn-deliveries-grid${single ? ' turn-deliveries-grid-single' : ''}`
  return (
    <div className="turn-deliveries" data-text-interaction-exclude="">
      <ul className={gridClass}>
        {visible.map((file) => (
          <li key={file.path}><DeliveryCard file={file} /></li>
        ))}
      </ul>
      {foldable && (
        <AnimatedCollapse
          open={expanded}
          unmountOnExit={false}
          id={listId}
          onExitComplete={hideRevealed}
        >
          {revealed && (
            <ul className={`${gridClass} turn-deliveries-grid-tail`} inert={!expanded}>
              {extra.map((file) => (
                <li key={file.path}><DeliveryCard file={file} /></li>
              ))}
            </ul>
          )}
        </AnimatedCollapse>
      )}
      {foldable && (
        <button
          type="button"
          className="turn-deliveries-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => {
            setRevealed(true)
            setExpanded((value) => !value)
          }}
        >
          {expanded
            ? t('deliveries.showFewer')
            : t('deliveries.showMore', { count: extra.length })}
        </button>
      )}
    </div>
  )
}
