// File preview "Open with" menu: hand a cwd file to an application on the
// SERVER machine (the machine the file lives on). This is the escape hatch for
// formats the in-app preview cannot render — a binary file still opens in its
// default application, an editor, or is revealed in the file manager.
//
// The brand-editor rows are data-driven: the shared OPEN_PATH_TARGET_SCOPE
// table decides which targets accept a file, and the installed-app probe
// (GET /open-path/apps) decides which editors exist. The two generic rows
// (default app / reveal) are fixed, and Copy path is client-side, so it
// survives a remote browser — where every process-launching row is hidden.

import { useRef, useState } from 'react'
import { useT } from '../../i18n/useT'
import { useOpenPathCapability } from '../../hooks/useOpenPathCapability'
import { useOpenPathApps } from '../../hooks/useOpenPathApps'
import { useOpenPath } from '../../hooks/useOpenPath'
import { useToast } from '../../hooks/useToast'
import { writeClipboard } from '../../hooks/useCopy'
import { ContextMenu, type ContextMenuItem } from '../ContextMenu'
import { IconMore } from '../icons/ToolIcons'
import {
  openPathTargetFitsPath,
  OPEN_PATH_APP_LABELS,
  type OpenPathTarget,
} from '../../../shared/open-path'

export function OpenWithMenu({ path }: { path: string }) {
  const t = useT('files')
  const tRuntime = useT('runtime')
  const local = useOpenPathCapability()
  const toast = useToast()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)

  // Client-side, so it is the one row that still works from a remote browser
  // (the launch rows run on the server machine and are gated below).
  const copyItem: ContextMenuItem = {
    label: t('openWith.copyPath'),
    onClick: () => {
      void writeClipboard(path).then((ok) => {
        if (ok) toast.success(t('openWith.copied'))
        else toast.error(tRuntime('copy.failed'))
      })
    },
  }
  const close = () => setAnchor(null)
  const toggle = () => {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    setAnchor((current) => (current ? null : { x: rect.right, y: rect.bottom + 4 }))
  }

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className="btn btn-icon-sm"
        aria-label={t('openWith.label')}
        title={t('openWith.label')}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={toggle}
      >
        <IconMore />
      </button>
      {anchor && (local === true ? (
        <LocalOpenWithMenu
          path={path}
          anchor={anchor}
          triggerRef={triggerRef}
          copyItem={copyItem}
          onClose={close}
        />
      ) : (
        <ContextMenu
          x={anchor.x}
          y={anchor.y}
          align="end"
          items={[copyItem]}
          onClose={close}
          triggerRef={triggerRef}
          autoFocus
          nonPrimary="close"
        />
      ))}
    </>
  )
}

/** The local-capability half: every launch target. Split from the gate so the
 *  installed-app probe (a local-only route) never runs for a remote browser. */
function LocalOpenWithMenu({
  path,
  anchor,
  triggerRef,
  copyItem,
  onClose,
}: {
  path: string
  anchor: { x: number; y: number }
  triggerRef: React.RefObject<HTMLElement | null>
  copyItem: ContextMenuItem
  onClose: () => void
}) {
  const t = useT('files')
  const apps = useOpenPathApps()
  const { open, pending } = useOpenPath()
  const toast = useToast()

  const editors = (apps ?? []).filter((target) => openPathTargetFitsPath(target, 'file', path))
  const launch = (target: OpenPathTarget) => {
    void open(target, path).then((outcome) => {
      if (!outcome.ok) toast.error(t('openWith.failed', { error: outcome.message ?? '' }))
    })
  }
  const items: ContextMenuItem[] = [
    { label: t('openWith.default'), disabled: pending !== null, onClick: () => launch('default') },
    { label: t('openWith.reveal'), disabled: pending !== null, onClick: () => launch('finder') },
    ...(editors.length > 0
      ? [
          { label: '' },
          ...editors.map((target) => ({
            label: OPEN_PATH_APP_LABELS[target],
            disabled: pending !== null,
            onClick: () => launch(target),
          })),
        ]
      : []),
    { label: '' },
    copyItem,
  ]

  return (
    <ContextMenu
      x={anchor.x}
      y={anchor.y}
      align="end"
      items={items}
      onClose={onClose}
      triggerRef={triggerRef}
      autoFocus
      nonPrimary="close"
    />
  )
}