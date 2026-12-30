// Side-panel Git page body (portaled by the visible Chat). The repository
// workbench is the built-in GitPanel over the native Git routes; when the
// agent is working in an isolated worktree (EnterWorktree, not yet exited) a
// second segment shows that worktree's own changes — the WorktreeChanges
// view, docked.

import { Suspense, useRef } from 'react'
import type { ReactNode } from 'react'
import { WorktreeChanges } from '../components/lazy-overlays'
import { useT } from '../i18n/useT'
import { useSlidingLens } from '../hooks/useSlidingLens'

export interface DockedWorktreeView {
  cwd: string | null
  branchName: string | null
  baseRef: string | null
  displayName: string
}

export type GitSegment = 'repo' | 'worktree'

export function GitPage({
  sessionId,
  worktree,
  segment,
  onSegmentChange,
  children,
}: {
  sessionId: string
  /** The active agent worktree, or null when there is none. */
  worktree: DockedWorktreeView | null
  /** Controlled segment, owned by ChatPanel so the composer shelf's worktree
   *  branch readout can reveal the Worktree view even while this page is
   *  already open on Repository. */
  segment: GitSegment
  onSegmentChange: (segment: GitSegment) => void
  /** The repository workbench (the built-in GitPanel). */
  children: ReactNode
}) {
  const t = useT('chat')
  const shown: GitSegment = worktree ? segment : 'repo'
  const segmentsRef = useRef<HTMLDivElement>(null)
  const { lensRef: segmentLensRef, ready: segmentLensReady } = useSlidingLens(
    segmentsRef,
    '.side-git-segment.on',
    2,
    3,
  )
  return (
    <div className="side-git-page">
      {worktree && (
        <div className="side-git-segments" role="tablist" aria-label={t('sidePanel.gitScope')} ref={segmentsRef}>
          <span
            className="side-git-lens"
            ref={segmentLensRef}
            data-ready={segmentLensReady ? 'true' : undefined}
            aria-hidden="true"
          />
          <button
            type="button"
            role="tab"
            aria-selected={shown === 'repo'}
            className={`side-git-segment${shown === 'repo' ? ' on' : ''}`}
            onClick={() => onSegmentChange('repo')}
          >
            {t('sidePanel.repository')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={shown === 'worktree'}
            className={`side-git-segment${shown === 'worktree' ? ' on' : ''}`}
            title={worktree.displayName}
            onClick={() => onSegmentChange('worktree')}
          >
            {t('sidePanel.worktree')}
          </button>
        </div>
      )}
      <div className="side-git-body" key={shown}>
        {shown === 'worktree' && worktree ? (
          <Suspense fallback={null}>
            <WorktreeChanges
              docked
              sessionId={sessionId}
              cwd={worktree.cwd}
              branchName={worktree.branchName}
              baseRef={worktree.baseRef}
              displayName={worktree.displayName}
              onClose={() => onSegmentChange('repo')}
            />
          </Suspense>
        ) : (
          children
        )}
      </div>
    </div>
  )
}
