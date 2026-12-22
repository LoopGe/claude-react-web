// The shared session status marker: one 6px dot for the passive states and
// the app's 12px `IconLoader` spinner for `working` (the same loading glyph
// the composer / settings use, spinning via `.glyph-spin`). Every surface
// that shows a session or task status (sidebar card, header tab, team member
// rows / breadcrumb, task board, @ picker) renders through this component or
// its exported spinner, so the working marker cannot drift between them.

import type { HTMLAttributes } from 'react'
import type { SessionDotStatus } from '../utils/session-status'
import { IconLoader } from './icons/ToolIcons'

/** The 12px loading glyph used wherever a session/task status is `working`.
 *  Exported for markers that carry their own slot class + motion (the header
 *  tab's `.session-nav-dot`), so the glyph markup stays in one place. */
export function SessionWorkingSpinner() {
  return <IconLoader size={12} className="glyph-spin" aria-hidden />
}

export interface SessionStatusDotProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, 'className' | 'children'> {
  /** Status suffix: working / unread / waiting / err / dormant / ended / live. */
  status: SessionDotStatus
  className?: string
}

export function SessionStatusDot({ status, className, ...rest }: SessionStatusDotProps) {
  const classes = `session-status-dot status-${status}${className ? ` ${className}` : ''}`
  if (status === 'working') {
    return (
      <span className={classes} {...rest}>
        <SessionWorkingSpinner />
      </span>
    )
  }
  return <span className={classes} {...rest} />
}
