// Git status chip in a chat panel's row 2: branch + dirty/ahead/behind/untracked
// counts at a glance. The verbose breakdown lives in the shared HoverPopover.
//
// Extracted from ChatPanel so the hover behavior is testable without mounting
// the panel; it owns only the trigger, the glyph and the hover card.

import { useRef } from 'react'
import { cx } from '../utils/cx'
import { gitChipText } from '../utils/git-chip'
import { useT, type TFunction } from '../i18n/useT'
import { IconGitBranch } from './icons/ToolIcons'
import { HoverPopover, HoverValue } from './HoverPopover'
import type { GitStatus } from '../../shared/git-types'

/** One <div> per line. Values use the shared HoverValue pill. */
function gitChipTitle(s: GitStatus, t: TFunction<'status'>) {
  const hl = (text: string) => <HoverValue>{text}</HoverValue>
  const lines = [
    <>{t('git.chip.branch')}: {hl(s.detached ? t('chatPanel.git.detachedHead') : (s.branch ?? t('git.chip.unknownBranch')))}</>,
    s.upstream ? <>{t('git.chip.upstream')}: {hl(s.upstream)}</> : t('chatPanel.git.noUpstream'),
  ]
  if (s.ahead > 0 || s.behind > 0) {
    lines.push(<>{t('git.chip.sync')}: {hl(t('git.chip.aheadBehind', { ahead: s.ahead, behind: s.behind }))}</>)
  }
  lines.push(<>{t('git.chip.state')}: {hl(s.state)}</>)
  lines.push(
    <>
      {t('git.chip.staged')}: {hl(String(s.staged.length))} · {t('git.chip.unstaged')}: {hl(String(s.unstaged.length))} · {t('git.chip.untracked')}:{' '}
      {hl(String(s.untracked.length))}
    </>,
  )
  lines.push(t('git.chip.openPanel'))
  return lines.map((line, i) => <div key={i}>{line}</div>)
}

export function ChatPanelGitChip({ status, onOpen }: { status: GitStatus; onOpen: () => void }) {
  const tStatus = useT('status')
  const ref = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={cx(
          'chat-panel-git-badge',
          status.state !== 'clean' && status.state !== 'dirty' ? 'conflict' : '',
          status.state === 'dirty' ? 'dirty' : '',
        )}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onOpen()
        }}
      >
        <IconGitBranch size={12} className="chat-panel-git-badge-icon" aria-hidden />
        <span className="chat-panel-git-badge-value">{gitChipText(status, tStatus)}</span>
      </button>
      <HoverPopover triggerRef={ref} side="bottom" align="end">
        <div className="hover-pop-stack">{gitChipTitle(status, tStatus)}</div>
      </HoverPopover>
    </>
  )
}