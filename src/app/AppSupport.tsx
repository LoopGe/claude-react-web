// App-level presentation helpers shared by the root shell.
// Extracted from App.tsx to keep the root component focused on orchestration.

import { useCallback, type CSSProperties, type MutableRefObject, type ReactNode } from 'react'
import { useDroppable } from '@dnd-kit/core'
import { ContextMenu } from '../components/ContextMenu'
import { buildGroupContextMenuItems, type GroupDeleteHandler, type GroupMenuDialogs } from '../components/session-list/groupMenuItems'
import { useT } from '../i18n/useT'
import { dndData } from '../dnd/payload'
import type { SessionGroup } from '../types'

/** The main panel grid as a dnd-kit drop zone (dropping a sidebar card on
 *  empty grid space opens the session). Must render INSIDE the App-level
 *  <DndContext> — useDroppable called outside a DndContext is a no-op
 *  dispatch and never registers the droppable. Merges App's bodyRef (panel
 *  column resize / scroll snapshotting read the element directly). */
export function MainGridDropZone({ bodyRef, className, style, panelCount, dropHintArmed, children }: {
  bodyRef: MutableRefObject<HTMLDivElement | null>
  className: string
  style?: CSSProperties
  panelCount: number
  /** True while a sidebar-card drag is airborne over an EMPTY grid — the
   *  zone then lights its drop ring + outcome pill on collision win. Gated to
   *  the empty grid: with panels open, main-body only wins collisions in the
   *  few-px gaps between them, where a full-area ring would strobe on every
   *  crossing (and a gap drop merely opens/focuses — the lightest outcome). */
  dropHintArmed: boolean
  children: ReactNode
}) {
  const t = useT('nav')
  const { setNodeRef, isOver } = useDroppable({ id: 'main-grid', data: dndData({ kind: 'main-grid' }) })
  // Stable merged ref — an inline arrow would detach/re-register the
  // droppable on every App render (and App re-renders on every WS frame).
  const mergedRef = useCallback((el: HTMLDivElement | null) => {
    bodyRef.current = el
    setNodeRef(el)
  }, [setNodeRef, bodyRef])
  const showHint = isOver && dropHintArmed
  return (
    <div
      ref={mergedRef}
      className={showHint ? `${className} drop-target` : className}
      data-panel-count={panelCount}
      style={style}
    >
      {showHint && <div className="dnd-drop-pill" aria-hidden>{t('shell.dropOpen')}</div>}
      {children}
    </div>
  )
}

/** Group context menu behind the header nav strip's group chips.
 *  Its own component (not inline JSX in App) so the ref-reading App handlers
 *  (move/delete group) arrive as opaque JSX props — passing them straight
 *  into a render-time buildGroupContextMenuItems call trips react-hooks/refs
 *  ("may read its value during render"); JSX props don't (same reason
 *  SessionList's identical menu is clean). */
export function StripGroupMenu({ anchor, group, groups, maxGroupSize, onMove, onNewSession, onRename, onDelete, dialogs, onClose }: {
  anchor: { x: number; y: number }
  group: SessionGroup
  groups: SessionGroup[]
  maxGroupSize: number
  onMove: (groupId: string, direction: 'up' | 'down') => void
  onNewSession: (groupId: string) => void
  onRename: (groupId: string, name: string) => void
  onDelete: GroupDeleteHandler
  dialogs: GroupMenuDialogs
  onClose: () => void
}) {
  const t = useT('nav')
  const idx = groups.findIndex((grp) => grp.id === group.id)
  return (
    <ContextMenu
      x={anchor.x}
      y={anchor.y}
      onClose={onClose}
      items={buildGroupContextMenuItems({
        group,
        canMoveUp: idx > 0,
        canMoveDown: idx >= 0 && idx < groups.length - 1,
        maxGroupSize,
        onMove,
        onNewSession,
        onRename,
        onDelete,
        dialogs,
        t,
      })}
    />
  )
}
