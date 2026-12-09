// Lightweight inline markers for transition tool calls (the retired EnterPlanMode,
// EnterWorktree, ExitWorktree). These are signal-only tool_use blocks with
// empty or minimal input — not actionable calls with rich content — so they
// render as thin divider-style cues instead of full ToolCard chrome.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { IconClipboardList, IconGitBranch } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'

// ---------------------------------------------------------------------------
// EnterPlanMode
// ---------------------------------------------------------------------------

/**
 * Lightweight inline marker for the retired EnterPlanMode tool. Historical
 * transcripts emit this
 * when it is about to start planning — the input is empty and there is nothing
 * to approve, so this is intentionally NOT a card with a body or status badge.
 * It reads as a thin divider-style cue ("Entered plan mode") so the transcript
 * shows the mode transition without the noise of an empty Plan proposal card.
 */
export function EnterPlanModeMarker() {
  const t = useT('transcript')
  return (
    <div className="enter-plan-marker" role="note" aria-label={t('tool.enterPlanAria')}>
      <span className="enter-plan-marker-icon" aria-hidden>
        <IconClipboardList size={13} />
      </span>
      <span className="enter-plan-marker-label">{t('tool.enterPlan')}</span>
      <span className="enter-plan-marker-sub truncate">{t('tool.enterPlanSub')}</span>
    </div>
  )
}

/** Lightweight inline marker for EnterWorktree / ExitWorktree. Like
 *  EnterPlanModeMarker these are mode-transition signals, not actionable tool
 *  calls with rich input — a full tool card would be noise.
 *
 *  EnterWorktree: shows the worktree name (new) or path basename (switch).
 *  ExitWorktree: shows the action (kept on disk / removed). */
export function WorktreeMarker({ input, action }: { input?: Record<string, unknown>; action: 'enter' | 'exit' }) {
  const t = useT('transcript')
  if (action === 'enter') {
    const name = typeof input?.name === 'string' ? input.name : null
    const path = typeof input?.path === 'string' ? input.path : null
    const label = path && !name ? t('tool.switchedWorktree') : t('tool.enteredWorktree')
    const detail = name ?? (path ? path.split(/[/\\]/).filter(Boolean).pop() : null)
    return (
      <div className="worktree-marker" role="note" aria-label={label}>
        <span className="worktree-marker-icon" aria-hidden>
          <IconGitBranch size={13} />
        </span>
        <span className="worktree-marker-label">{label}</span>
        {detail && (
          <span className="worktree-marker-sub truncate">
            <code>{detail}</code>
          </span>
        )}
      </div>
    )
  }
  // exit
  const act =
    input?.action === 'remove' ? t('tool.worktreeRemoved')
    : input?.action === 'keep' ? t('tool.worktreeKept')
    : t('tool.worktreeExited')
  return (
    <div className="worktree-marker" role="note" aria-label={t('tool.exitedWorktree')}>
      <span className="worktree-marker-icon" aria-hidden>
        <IconGitBranch size={13} />
      </span>
      <span className="worktree-marker-label">{t('tool.exitedWorktree')}</span>
      <span className="worktree-marker-sub truncate">{act}</span>
    </div>
  )
}
