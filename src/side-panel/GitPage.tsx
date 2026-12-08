// Side-panel Git page body (portaled by the visible Chat). The repository
// workbench is the built-in GitPanel over the native Git routes; when the
// agent is working in an isolated worktree (EnterWorktree, not yet exited) a
// second segment shows that worktree's own changes — the WorktreeChanges
// view, docked.

import { useState, type ReactNode } from 'react'
import { WorktreeChanges } from '../components/WorktreeChanges'
import { useT } from '../i18n/useT'

export interface DockedWorktreeView {
  cwd: string | null
  branchName: string | null
  baseRef: string | null
  displayName: string
}

type Segment = 'repo' | 'worktree'

export function GitPage({
  sessionId,
  worktree,
  children,
}: {
  sessionId: string
  /** The active agent worktree, or null when there is none. */
  worktree: DockedWorktreeView | null
  /** The repository workbench (the built-in GitPanel). */
  children: ReactNode
}) {
  const t = useT('chat')
  const [segment, setSegment] = useState<Segment>('repo')
  const shown: Segment = worktree ? segment : 'repo'
  return (
    <div className="side-git-page">
      {worktree && (
        <div className="side-git-segments" role="tablist" aria-label={t('sidePanel.gitScope')}>
          <button
            type="button"
            role="tab"
            aria-selected={shown === 'repo'}
            className={`side-git-segment${shown === 'repo' ? ' on' : ''}`}
            onClick={() => setSegment('repo')}
          >
            {t('sidePanel.repository')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={shown === 'worktree'}
            className={`side-git-segment${shown === 'worktree' ? ' on' : ''}`}
            title={worktree.displayName}
            onClick={() => setSegment('worktree')}
          >
            {t('sidePanel.worktree')}
          </button>
        </div>
      )}
      <div className="side-git-body" key={shown}>
        {shown === 'worktree' && worktree ? (
          <WorktreeChanges
            docked
            sessionId={sessionId}
            cwd={worktree.cwd}
            branchName={worktree.branchName}
            baseRef={worktree.baseRef}
            displayName={worktree.displayName}
            onClose={() => setSegment('repo')}
          />
        ) : (
          children
        )}
      </div>
    </div>
  )
}
