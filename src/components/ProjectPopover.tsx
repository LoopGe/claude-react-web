// Project popover for the session-header project chip.
//
// Replaces the old cwd Tooltip: the chip (avatar + project basename) now
// CLICKS open this popover, which carries what the chip can't fit — the full
// cwd path plus quick actions. The actions execute on the SERVER machine
// (where the project files live), so Reveal-in-Finder / Open-in-Terminal are
// gated on the per-request loopback probe (useOpenPathCapability); Copy path
// is client-side and always shown.
//
// Positioning, portal, animation and dismissal live in AnchoredPopover.
// This file owns only the project identity and server/client actions. The
// shared shell anchors BELOW the chip and flips above when space runs out.

import { memo, useState } from 'react'
import { useOpenPathCapability } from '../hooks/useOpenPathCapability'
import { useOpenPathApps } from '../hooks/useOpenPathApps'
import { useOpenPath } from '../hooks/useOpenPath'
import { useCopy } from '../hooks/useCopy'
import { isMacClient } from '../utils/client-platform'
import { useT } from '../i18n/useT'
import { AnchoredPopover } from './AnchoredPopover'
import { basenameOf, initialOf } from '../utils/paths'
import { OPEN_PATH_APP_LABELS, type OpenPathTarget } from '../../shared/open-path'
import { IconCheck, IconCopy, IconFolder, IconTerminal } from './icons/ToolIcons'
import { OpenPathIcon } from './icons/OpenPathIcon'
import { BRAND_ICONS } from './icons/BrandIcons'

/** Project switching section: recents plus a folder browser. Omitted = the
 *  popover is read-only (path + open/copy actions only). */
export interface ProjectSwitcher {
  recents: readonly string[]
  /** True while a turn is in flight: the server refuses a relocation then. */
  busy: boolean
  onSelect: (path: string) => void
  onBrowse: () => void
  onForget?: (path: string) => void
}

export interface ProjectPopoverProps {
  /** The session's working directory (the project root). */
  path: string
  switcher?: ProjectSwitcher
  /** The chip element — the anchor for positioning and the
   *  useOutsideMouseDown trigger exemption. */
  triggerRef: React.RefObject<HTMLElement | null>
  onClose: () => void
}

export const ProjectPopover = memo(function ProjectPopover({
  path,
  switcher,
  triggerRef,
  onClose,
}: ProjectPopoverProps) {
  const t = useT('nav')
  const local = useOpenPathCapability()
  const apps = useOpenPathApps()
  const { copied, copy } = useCopy()
  // The launch helper is shared with the session context-menu's "Open in …"
  // items (useOpenPath owns the in-flight guard and outcome normalization);
  // this popover keeps its inline error row as the presentation.
  const { open, pending: pendingTarget } = useOpenPath()
  const [openError, setOpenError] = useState<string | null>(null)

  const openOnServer = (target: OpenPathTarget) => {
    if (pendingTarget) return
    setOpenError(null)
    void open(target, path).then((outcome) => {
      if (!outcome.ok) setOpenError(outcome.message ?? t('projectPopover.openFailed'))
    })
  }

  return (
    <AnchoredPopover
      className="project-pop"
      ariaLabel={t('projectPopover.aria', { name: basenameOf(path) })}
      triggerRef={triggerRef}
      placement={switcher ? 'above' : 'below'}
      onClose={onClose}
    >
      <div className="project-pop-head">
        <span className="project-pop-avatar" aria-hidden>
          {initialOf(path)}
        </span>
        <span className="project-pop-name">{basenameOf(path)}</span>
      </div>
      <code className="project-pop-path" title={path}>
        {path}
      </code>
      <div className="project-pop-actions">
        <button type="button" className="project-pop-action" onClick={() => void copy(() => path)}>
          {copied ? <IconCheck /> : <IconCopy aria-hidden />}
          {copied ? t('projectPopover.copied') : t('projectPopover.copyPath')}
        </button>
        {local && (
          <>
            <button
              type="button"
              className="project-pop-action"
              disabled={pendingTarget !== null}
              onClick={() => openOnServer('finder')}
            >
              <OpenPathIcon target="finder" fallback={<IconFolder size={14} />} />
              {isMacClient() ? t('menu.revealFinder') : t('menu.openFileManager')}
            </button>
            <button
              type="button"
              className="project-pop-action"
              disabled={pendingTarget !== null}
              onClick={() => openOnServer('terminal')}
            >
              <OpenPathIcon target="terminal" fallback={<IconTerminal size={14} />} />
              {isMacClient() ? t('menu.openTerminal') : t('menu.openTerminalLower')}
            </button>
            {/* Brand "Open in …" buttons — the targets the /apps probe
                reports installed on the server machine, rendered with their
                brand glyphs (filled by the themed --brand-* variables). Same
                gates and launch helper as the generic entries above, and the
                same wording as the session context-menu's open-in group. */}
            {apps?.map((target) => {
              const BrandIcon = BRAND_ICONS[target]
              if (BrandIcon === undefined) return null
              return (
                <button
                  key={target}
                  type="button"
                  className="project-pop-action"
                  disabled={pendingTarget !== null}
                  onClick={() => openOnServer(target)}
                >
                  <BrandIcon size={14} aria-hidden />
                  {OPEN_PATH_APP_LABELS[target]}
                </button>
              )
            })}
          </>
        )}
      </div>
      {openError && <div className="project-pop-error">{openError}</div>}
      {switcher && (
        <div className="project-pop-switch">
          <div className="project-pop-switch-title">{t('projectPopover.switchTitle')}</div>
          {switcher.busy && <div className="project-pop-hint">{t('projectPopover.busy')}</div>}
          <ul className="project-pop-recents" role="list">
            {switcher.recents.filter((p) => p !== path).slice(0, 6).map((p) => (
              <li key={p} className="project-pop-recent-row">
                <button
                  type="button"
                  className="project-pop-recent"
                  title={p}
                  disabled={switcher.busy}
                  onClick={() => {
                    switcher.onSelect(p)
                    onClose()
                  }}
                >
                  <span className="project-pop-avatar" aria-hidden>{initialOf(p)}</span>
                  <span className="project-pop-recent-name">{basenameOf(p)}</span>
                </button>
                {switcher.onForget && (
                  <button
                    type="button"
                    className="project-pop-recent-forget"
                    aria-label={t('projectPopover.forget')}
                    title={t('projectPopover.forget')}
                    onClick={() => switcher.onForget?.(p)}
                  >
                    ×
                  </button>
                )}
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="project-pop-action"
            disabled={switcher.busy}
            onClick={() => {
              switcher.onBrowse()
              onClose()
            }}
          >
            <IconFolder size={14} aria-hidden />
            {t('projectPopover.browse')}
          </button>
        </div>
      )}
    </AnchoredPopover>
  )
})
