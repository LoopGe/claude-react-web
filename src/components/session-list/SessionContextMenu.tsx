import { useContext } from 'react'
import { ContextMenu, type ContextMenuItem } from '../ContextMenu'
import { useT } from '../../i18n/useT'
import { writeClipboard } from '../../hooks/useCopy'
import { ToastShowContext } from '../../hooks/toastContext'
import { useOpenPathCapability } from '../../hooks/useOpenPathCapability'
import { useOpenPathApps } from '../../hooks/useOpenPathApps'
import { useOpenPath } from '../../hooks/useOpenPath'
import { isMacClient } from '../../utils/client-platform'
import { BRAND_ICONS } from '../icons/BrandIcons'
import { OpenPathIcon } from '../icons/OpenPathIcon'
import { IconTerminal } from '../icons/ToolIcons'
import { isOpenPathAppTarget, OPEN_PATH_APP_LABELS, type OpenPathTarget } from '../../../shared/open-path'
import type { SessionGroup, SessionInfo } from '../../types'
import { sessionTitleOrFallback } from '../../utils/session-title'
import { groupSizeLabel } from '../../utils/group-active'
import { worktreeDeleteWarning } from './worktree-delete-warning'
import { permanentDeleteMenuItem, type SessionDeleteHandler } from '../session-delete-menu'
import {
  IconPencil,
  IconTrash,
  IconFolder,
  IconArrowUp,
  IconArrowDown,
  IconX,
  IconGitFork,
  IconCopy,
  IconRefresh,
  IconClipboard,
  IconMoon,
  IconLayers,
  IconExternalLink,
  IconPin,
  IconPinOff,
  IconClock,
} from '../icons/ToolIcons'

export interface SessionContextMenuProps {
  anchor: { x: number; y: number; id: string }
  session?: SessionInfo
  isOpen: boolean
  onClose: () => void
  onRename: (s: SessionInfo) => void
  onClosePanel: (id: string) => void
  onDelete: SessionDeleteHandler
  /** Put a live, idle session into dormant state (release the SDK
   *  subprocess) without deleting it. Reversible via resume. */
  onSleep: (id: string) => void
  /** Pin/unpin a session to the top of its sidebar section. */
  onTogglePin?: (id: string) => void
  /** Keyboard-accessible alternative to drag-reorder. Moves the session
   *  one step up/down within its current sidebar section. `canMoveUp` /
   *  `canMoveDown` reflect whether a neighbour exists in that direction
   *  (false at the section edges). */
  onMove?: (id: string, direction: 'up' | 'down') => void
  canMoveUp?: boolean
  canMoveDown?: boolean
  /** Fork the session: POSTs /sessions/:id/fork on the server, which
   *  spawns a new Query seeded from this session's transcript. The new
   *  session appears in the sidebar via the global created event. */
  onFork: (id: string) => void
  /** Create a new empty session reusing the source's cwd/model/permissionMode. */
  onNewLikeThis: (id: string) => void
  /** Open the automations manager pre-targeted at this session. */
  onAutomate?: (id: string) => void
  /** Delete the session and create a fresh one with the same config. */
  onRestart: (id: string) => void
  // --- Group actions ---
  groups: SessionGroup[]
  onAddToGroup: (sessionId: string, groupId: string) => void
  /** Per-group capacity — the threshold for "is this group full?". Uses
   *  App's `maxGroupSize` (NOT `maxOpen`, which is squeezed to 1 on mobile). */
  maxGroupSize: number
  /** Optional success-feedback callback (e.g. after clipboard copy). */
  onShowSuccess?: (msg: string) => void
  /** Trigger a custom confirmation dialog instead of window.confirm.
   *  Called with a config object; the dialog is rendered by the parent. */
  onAskConfirm?: (config: {
    title: string
    message: React.ReactNode
    confirmLabel: string
    destructive?: boolean
    onConfirm: () => void | Promise<void>
  }) => void
}

export function SessionContextMenu({
  anchor,
  session,
  isOpen,
  onClose,
  onRename,
  onClosePanel,
  onDelete,
  onSleep,
  onTogglePin,
  onMove,
  canMoveUp,
  canMoveDown,
  onFork,
  onNewLikeThis,
  onAutomate,
  onRestart,
  groups,
  onAddToGroup,
  maxGroupSize,
  onShowSuccess,
  onAskConfirm,
}: SessionContextMenuProps) {
  // Both copy items below report their own outcome — success through
  // `onShowSuccess`, failure through a toast — because the menu closes on click
  // and leaves no element to flip. The push-only context is read directly
  // rather than through `useToast`, which THROWS outside a provider; this menu
  // previously needed no provider at all and must not start requiring one.
  // Declared above the null-session early return: hooks can't run conditionally.
  const showToast = useContext(ToastShowContext)
  // Open-in group inputs (hooks before the null-session early return). The
  // three gates ALL hold or the group is absent: loopback capability, the
  // target being installed on the server machine, and a session cwd.
  const local = useOpenPathCapability()
  const apps = useOpenPathApps()
  const { open: openOnServer, pending: openPending } = useOpenPath()
  const t = useT('nav')
  const tRuntime = useT('runtime')
  if (!session) return null
  const items: ContextMenuItem[] = [
    {
      label: t('menu.rename'),
      icon: <IconPencil size={14} />,
      onClick: () => onRename(session),
    },
    ...(onTogglePin
      ? [{
          label: session.pinned ? t('menu.unpin') : t('menu.pin'),
          icon: session.pinned ? <IconPinOff size={14} /> : <IconPin size={14} />,
          onClick: () => onTogglePin(anchor.id),
        } as ContextMenuItem]
      : []),
    {
      label: t('menu.fork'),
      icon: <IconGitFork size={14} />,
      // Disabled until the SDK has flushed at least one completed turn to
      // ~/.claude/projects/<cwd>/<id>.jsonl — the CLI otherwise errors with
      // "No conversation found with session ID" when we hand it resume:id.
      // lastTurnAt is set only when a real `result` comes back from the
      // pump, so it's a reliable ground truth.
      //
      // Also disable for terminated sessions — the server's fork() probes
      // disk and marks the source terminated when the jsonl is gone (e.g.
      // user manually cleaned it up, machine migration). Re-clicking after
      // that point would just re-trip the same 410.
      disabled: !session.lastTurnAt || session.terminated,
      onClick: () => onFork(anchor.id),
    },
    {
      label: t('menu.newLikeThis'),
      icon: <IconCopy size={14} />,
      onClick: () => {
        // If the source is in a group that's already full, the copy can't
        // join it and will be created ungrouped. Warn + confirm first so the
        // user isn't surprised by an orphaned session.
        const sessionGroup = groups.find((g) => g.sessionIds.includes(anchor.id))
        if (
          sessionGroup &&
          sessionGroup.sessionIds.length >= maxGroupSize &&
          onAskConfirm
        ) {
          onAskConfirm({
            title: t('menu.groupFull.title'),
            message: (
              <p>
                {t('menu.groupFull.message', { name: sessionGroup.name, count: maxGroupSize })}
              </p>
            ),
            confirmLabel: t('menu.groupFull.confirm'),
            onConfirm: () => onNewLikeThis(anchor.id),
          })
          return
        }
        onNewLikeThis(anchor.id)
      },
    },
    ...(onAutomate
      ? [{
          label: t('menu.automate'),
          icon: <IconClock size={14} />,
          onClick: () => onAutomate(anchor.id),
        } as ContextMenuItem]
      : []),
    {
      label: t('menu.restart'),
      icon: <IconRefresh size={14} />,
      onClick: () => {
        if (session.messageCount > 0) {
          const title = sessionTitleOrFallback(session)
          if (onAskConfirm) {
            onAskConfirm({
              title: t('menu.restart.title'),
              message: <p>{t('menu.restart.message', { name: title })}</p>,
              confirmLabel: t('menu.restart.confirm'),
              onConfirm: () => onRestart(anchor.id),
            })
            return
          }
        }
        onRestart(anchor.id)
      },
    },
    {
      // Sleep is the reversible counterpart to Delete: unload the SDK
      // subprocess + subscribers to free resources, but keep the on-disk
      // metadata + transcript so resume() brings the session back. Only
      // offered for idle live sessions — the server's idle guard rejects
      // anything mid-turn (working / pending permission / queued input),
      // and dormant / terminated sessions have nothing to release.
      label: t('menu.sleep'),
      icon: <IconMoon size={14} />,
      disabled: session.phase !== 'idle',
      onClick: () => onSleep(anchor.id),
    },
    // Keyboard-accessible reorder (drag-and-drop alternative). Only shown
    // when a move handler is wired and at least one direction is possible.
    ...(onMove && (canMoveUp || canMoveDown)
      ? [
          { label: '' } as ContextMenuItem,
          {
            label: t('menu.moveUp'),
            icon: <IconArrowUp size={14} />,
            disabled: !canMoveUp,
            onClick: () => onMove(anchor.id, 'up'),
          } as ContextMenuItem,
          {
            label: t('menu.moveDown'),
            icon: <IconArrowDown size={14} />,
            disabled: !canMoveDown,
            onClick: () => onMove(anchor.id, 'down'),
          } as ContextMenuItem,
        ]
      : []),
    { label: '' }, // separator before group actions
    // --- Group actions (exclusive membership — session is in at most one group) ---
    ...(() => {
      const sessionGroup = groups.find((g) => g.sessionIds.includes(anchor.id))
      // Only show groups with space (and not the current group)
      const availableGroups = groups.filter(
        (g) => g.id !== sessionGroup?.id && g.sessionIds.length < maxGroupSize,
      )
      const items: ContextMenuItem[] = []
      // "Remove from group" — only if session is currently in a group
      if (sessionGroup) {
        items.push({
          label: t('menu.removeFromGroup'),
          icon: <IconX size={14} />,
          onClick: () => onAddToGroup(anchor.id, ''),
        })
      }
      if (availableGroups.length > 0) {
        // A real submenu (the flyout machinery in ContextMenu) — replaces the
        // old disabled header row + space-padded pseudo-children.
        items.push({
          label: t('menu.moveToGroup'),
          icon: <IconLayers size={14} />,
          children: availableGroups.map((g) => ({
            label: `${g.name} (${groupSizeLabel(g.sessionIds.length, maxGroupSize)})`,
            onClick: () => onAddToGroup(anchor.id, g.id),
          })),
        })
      }
      return items
    })(),
    {
      label: t('menu.copySessionId'),
      icon: <IconClipboard size={14} />,
      onClick: async () => {
        if (await writeClipboard(session.id)) onShowSuccess?.(t('menu.copySessionIdDone'))
        else showToast?.('error', tRuntime('copy.failed'))
      },
    },
    {
      label: t('menu.copyCwd'),
      icon: <IconFolder size={14} />,
      disabled: !session.cwd,
      onClick: async () => {
        // Captured into a local: the narrowing on `session.cwd` doesn't survive
        // into the async continuation.
        const cwd = session.cwd
        if (!cwd) return
        if (await writeClipboard(cwd)) onShowSuccess?.(t('menu.copyCwdDone'))
        else showToast?.('error', tRuntime('copy.failed'))
      },
    },
    // --- Open-in group: launch the session cwd in a file manager / terminal /
    // editor ON THE SERVER MACHINE (the open-path routes). Same launch helper
    // as the project popover's buttons; availability comes from GET
    // /open-path/apps so a target that isn't installed is never offered.
    // Rendered as ONE submenu parent — the group was 7 flat rows and was
    // diluting an already-long primary menu.
    ...(() => {
      const cwd = session.cwd
      if (local !== true || apps === null || !cwd) return []
      const targets: OpenPathTarget[] = ['finder', 'terminal', ...apps]
      const items: ContextMenuItem[] = []
      for (const target of targets) {
        const icon =
          target === 'finder' ? (
            // The two OS targets render the REAL OS icon extracted by the
            // server (OpenPathIcon), falling back to the generic glyph when
            // this machine/client pairing has no extraction.
            <OpenPathIcon target="finder" fallback={<IconFolder size={14} />} />
          ) : target === 'terminal' ? (
            <OpenPathIcon target="terminal" fallback={<IconTerminal size={14} />} />
          ) : BRAND_ICONS[target] ? (
            // Brand glyphs are keyed by the exact target id (BrandIcons).
            (() => {
              const BrandIcon = BRAND_ICONS[target]!
              return <BrandIcon size={14} />
            })()
          ) : null
        if (!icon) continue
        const label =
          target === 'finder'
            ? isMacClient()
              ? t('menu.revealFinder')
              : t('menu.openFileManager')
            : target === 'terminal'
              ? isMacClient()
                ? t('menu.openTerminal')
                : t('menu.openTerminalLower')
              : isOpenPathAppTarget(target)
                // File/OS targets are never in `apps` (OPEN_PATH_APP_TARGETS
                // has no install probe for them) — unreachable here, but the
                // guard keeps this a stable narrowing as targets grow.
                ? OPEN_PATH_APP_LABELS[target]
                : undefined
        if (label === undefined) continue
        items.push({
          label,
          icon,
          disabled: openPending !== null,
          onClick: () => {
            void openOnServer(target, cwd).then((outcome) => {
              if (!outcome.ok) showToast?.('error', outcome.message ?? t('menu.openFailed', { path: cwd }))
            })
          },
        })
      }
      // Nothing available (or only the gated-out brand targets): no group at
      // all, not an empty parent.
      if (items.length === 0) return []
      return [{ label: '' } as ContextMenuItem, { label: t('menu.openIn'), icon: <IconExternalLink size={14} />, children: items }]
    })(),
    { label: '' }, // separator
    // "Close panel" is only offered for ungrouped sessions. A grouped
    // session already has "Remove from group" above, and under the
    // synced-group model closing a member == removing it from the group
    // (App.closeSession), so the two items would be redundant.
    ...(isOpen && !groups.some((g) => g.sessionIds.includes(anchor.id))
      ? [
          {
            label: t('menu.closePanel'),
            icon: <IconX size={14} />,
            onClick: () => onClosePanel(anchor.id),
          } as ContextMenuItem,
        ]
      : []),
    { label: '' }, // separator
    {
      label: t('menu.delete'),
      icon: <IconTrash size={14} />,
      danger: true,
      onClick: async () => {
        // Always confirm before an irreversible delete, even for empty
        // scratch sessions. The delete fires only after the user confirms.
        // The worktree-status probe resolves BEFORE the dialog opens, so an
        // isolated session's uncommitted-worktree warning is part of the
        // message the user actually confirms against.
        const title = sessionTitleOrFallback(session)
        if (onAskConfirm) {
          onAskConfirm({
            title: t('menu.delete.title'),
            message: (
              <>
                <p>{t('menu.delete.message', { name: title })}</p>
                <p>{t('menu.delete.hint')}</p>
                {await worktreeDeleteWarning(session, t)}
              </>
            ),
            confirmLabel: t('menu.delete.confirm'),
            destructive: true,
            onConfirm: () => onDelete(anchor.id),
          })
          return
        }
        onDelete(anchor.id)
      },
    },
    { label: '' },
    permanentDeleteMenuItem(session, onDelete, t, onAskConfirm),
  ]

  return <ContextMenu x={anchor.x} y={anchor.y} items={items} onClose={onClose} />
}
