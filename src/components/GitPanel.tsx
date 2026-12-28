// Built-in per-session Git workbench — interactive view of branch state,
// file changes, commits, stashes, remotes, and worktrees. The visible Chat
// portals it into the side panel's Git page (wide viewports); `docked`
// drops the overlay card chrome and fills the page. Narrow viewports have
// no Git surface.
//
// Capabilities:
//   - Status: staged / unstaged / untracked sections with per-row
//     stage / unstage / discard and section-level bulk actions
//   - Commit form: message textarea + Commit / Amend; an AI button
//     pre-fills the textarea from the staged diff
//   - Branches: current + list + new branch + checkout with optional
//     auto-stash on conflict
//   - Stashes: list with pop / drop + "stash all changes"
//   - Remote: pull / push / force-push
//   - Worktrees: list linked worktrees, create / prune / remove
//   - Recent commits: expand to changed files and their diffs
//   - In-progress state banners (merge / rebase / cherry-pick) with
//     abort buttons
//
// All destructive operations (discard, drop, abort, amend, force
// checkout) are gated by <ConfirmDialog>.

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useGitWrite } from '../hooks/useGitWrite'
import { ConfirmDialog } from './ConfirmDialog'
import { fileResource, diffResource } from '../../shared/resource-address'
import { resolveAbsolutePath } from '../utils/paths'
import { useOpenResource } from '../resources/context'
import { isWriteKeyInert } from './git-keyboard'
import { HoverHint } from './HoverHint'
import { IconX, IconAlertTriangle, IconRefresh, IconLoader, IconGitBranch, IconArrowUp, IconArrowDown, IconSearch } from './icons/ToolIcons'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { AnimatePresence } from 'motion/react'
import type {
  GitCommitResponse,
  GitFileEntry,
  GitRangeFile,
  GitStatusResponse,
} from '../../shared/git-types'
import { formatError } from '../utils/format-error'

interface Props {
  /** Session id powering the per-session POST routes (writes) and WS
   *  subscription (auto-refresh). Required for any of the write
   *  operations to function. */
  sessionId: string
  /** Working directory the panel is operating against. Defined whenever a
   *  session is live, but accepted as undefined defensively so a cwd swap
   *  mid-render doesn't crash. */
  cwd: string | undefined
  /** Latest status snapshot from useGitStatus. May be null while the
   *  initial fetch is in flight, or { isRepo: false } on a race. */
  status: GitStatusResponse | null
  loading: boolean
  error: string | null
  onRefresh: () => void
  onClose: () => void
  /** The side panel's Git page: fills its slot instead of animating an
   *  overlay card's height. */
  docked?: boolean
}

import { type ConfirmState, sumChanges } from './git-panel-helpers'
import {
  Section,
  EmptyHint,
  FileRow,
  UntrackedRow,
  CommitBar,
  BranchesSection,
  StashesSection,
  RemoteSection,
  WorktreesSection,
  CommitList,
} from './GitPanelSections'

export const GitPanel = memo(function GitPanel({ sessionId, cwd, status, loading, error, onRefresh, onClose, docked }: Props) {
  const t = useT('git')
  const tRuntime = useT('runtime')
  const writeOps = useGitWrite(sessionId)
  const openResource = useOpenResource()
  const setPanelOs = useOverlayScrollbar({ autoHide: 'leave' })
  // Git op failures used to render an in-panel error strip; they now
  // surface as global toasts so the user sees them even if they've
  // already moved off the Git overlay.
  const toast = useToast()
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  // File-filter query and keyboard-selection index across the visible rows.
  const [filter, setFilter] = useState('')
  const [selectedIdx, setSelectedIdx] = useState(0)
  // Expanded commit accordion (one at a time) + its file-list cache. The
  // cache lives HERE, not per row, so collapsing a commit (or the whole
  // Recent-commits section) and re-expanding never refetches. Held in state
  // rather than a ref because it is READ during render (the keyboard list
  // folds the open commit's files in); the instance is created once and only
  // ever mutated by useCachedCommitFiles' write-through, never replaced.
  const [expandedCommit, setExpandedCommit] = useState<string | null>(null)
  const [commitFileCache] = useState(() => new Map<string, GitCommitResponse>())
  const panelRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const scrollContentRef = useRef<HTMLDivElement | null>(null)
  const scrollRefMerged = useMergedRef(scrollRef, setPanelOs)

  // Which body route renders. The keyed `.git-panel-scroll` box below is
  // rendered by EVERY route (loading / error / not-repo / repo) so its DOM node
  // — and the height hook's ResizeObserver target — survives a route swap; the
  // hook then tweens the box between routes instead of the body snapping.
  const route = error
    ? 'error'
    : !cwd || (status && status.isRepo === false)
      ? 'not-repo'
      : !status
        ? 'loading'
        : 'repo'
  const repoStatus = status && status.isRepo !== false ? status : null
  const totalFiles = repoStatus ? repoStatus.staged.length + repoStatus.unstaged.length + repoStatus.untracked.length : 0
  const inProgress = repoStatus ? repoStatus.state !== 'clean' && repoStatus.state !== 'dirty' : false

  // The scroller grows/shrinks as routes swap, the filter bar / in-progress
  // banner mount, and file lists load; tween its height instead of jumping. The
  // measure caps at the card ceiling (pin-independent). The observer watches the
  // content-sized wrapper; the key also drives the tween without a resize.
  // Section folds (AnimatedDetails) and row diffs (AnimatedCollapse in
  // GitFileRow) own their own height motion — the hook stands down for them.
  const measureScrollHeight = useCallback(() => {
    // Docked: the page is a stable flex column, so there is no card to
    // tween against — stand the height hook down (null = refuse to
    // measure, which disables both the key-driven and observer tweens).
    if (docked) return null
    const box = scrollRef.current
    const content = scrollContentRef.current
    const card = box?.closest('.git-panel') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [docked])
  useAutoHeightTransition(scrollRef, `${route}|${loading}|${error ?? ''}|${totalFiles > 0}|${inProgress}`, {
    measureTargetHeight: measureScrollHeight,
    observe: scrollContentRef,
  })

  // Focus the panel on open so ↑↓/s/u/x/Enter keyboard selection works
  // immediately. The Overlay focus trap leaves focus on the backdrop div (the
  // panel's PARENT), so keydown events bubble up from the backdrop and never
  // reach this <aside>. Focusing the aside puts the keydown origin inside the
  // panel — and inside the trap, which then leaves it alone.
  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  // Stable so memoized rows keep a fixed prop reference. Clicking a row moves
  // the keyboard-selection highlight to that row's flattened index.
  const selectRow = useCallback((index: number) => setSelectedIdx(index), [])

  // Commit accordion: one commit open at a time; clicking an open one collapses it.
  const toggleCommit = useCallback((hash: string) => {
    setExpandedCommit((prev) => (prev === hash ? null : hash))
  }, [])

  // Stable so memoized FileRow/UntrackedRow don't re-render when it's passed
  // down. Git status paths are relative to the WORK TREE ROOT (repoRoot),
  // not to the session cwd — anchoring against cwd would resolve the wrong
  // file whenever the session cwd is a subdirectory of the repo. readFile
  // wants an absolute path; the SDK resolves it against the session cwd.
  const handleOpenFile = useCallback(
    (path: string) => {
      const base = status && 'repoRoot' in status ? status.repoRoot : cwd
      const absPath = resolveAbsolutePath(base, path)
      // The resource preview is a portal modal that stacks ABOVE this overlay,
      // so the Git panel (with its filter/expanded rows/commit draft) stays
      // mounted behind it.
      openResource(sessionId, fileResource(sessionId, absPath))
    },
    [cwd, status, sessionId, openResource],
  )

  // Git status paths are repo-root relative; every row diff must be anchored at
// the same root (a subdirectory session cwd would make the pathspec miss).
  const diffBase = status && 'repoRoot' in status ? status.repoRoot : cwd

  // Open the expanded row's diff as a resource (the file-name click above
  // keeps opening the file content). Stable so memoized rows don't re-render.
  const handleOpenDiff = useCallback(
    (path: string, staged: boolean) => {
      if (!diffBase) return
      openResource(
        sessionId,
        diffResource({
          sessionId,
          cwd: diffBase,
          path,
          basis: staged ? { type: 'staged' } : { type: 'worktree' },
        }),
      )
    },
    [diffBase, sessionId, openResource],
  )

  // Helper used inside event handlers: run a write op and translate
  // any rejection into a toast. Returns void so callers can `void run(...)`.
  async function runOp(label: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn()
    } catch (err) {
      const msg = formatError(err)
      toast.error(tRuntime('git.actionFailed', { action: label, message: msg }))
    }
  }

  /** Run a write op behind a ConfirmDialog. The dialog stays mounted
   *  while the op is in flight (busy) and only unmounts after the
   *  promise settles, so a slow git command doesn't visually jump. */
  function askThenRun(state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) {
    setConfirm({
      ...state,
      onConfirm: async () => {
        setConfirmBusy(true)
        try {
          await fn()
        } catch (err) {
          const msg = formatError(err)
          toast.error(tRuntime('git.actionFailed', { action: errLabel, message: msg }))
        } finally {
          setConfirmBusy(false)
          setConfirm(null)
        }
      },
    })
  }

  // ── Empty / error states ────────────────────────────────────────
  if (error) {
    return (
      <aside className="git-panel" role="region" aria-label={t('panel.aria')}>
        <header className="git-panel-header" key="header">
          <span className="git-panel-branch"><IconGitBranch size={14} /> {t('panel.aria')}</span>
          <span className="git-panel-spacer" />
          <HoverHint label={t('action.refresh')} side="bottom">
            <button className="git-panel-icon-btn" onClick={onRefresh} aria-label={t('action.refresh')}><IconRefresh size={14} /></button>
          </HoverHint>
          <HoverHint label={t('action.close')} side="bottom">
            <button className="git-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
          </HoverHint>
        </header>
        <div className="git-panel-scroll" key="scroll" ref={scrollRefMerged}>
          <div className="git-panel-scroll-content" ref={scrollContentRef}>
            <div className="git-panel-empty">
              <p className="git-panel-error">{error}</p>
              <button className="git-panel-action" onClick={onRefresh}>{t('action.tryAgain')}</button>
            </div>
          </div>
        </div>
      </aside>
    )
  }

  if (!cwd || (status && status.isRepo === false)) {
    return (
      <aside className="git-panel" role="region" aria-label={t('panel.aria')}>
        <header className="git-panel-header" key="header">
          <span className="git-panel-branch"><IconGitBranch size={14} /> {t('panel.aria')}</span>
          <span className="git-panel-spacer" />
          <HoverHint label={t('action.close')} side="bottom">
            <button className="git-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
          </HoverHint>
        </header>
        <div className="git-panel-scroll" key="scroll" ref={scrollRefMerged}>
          <div className="git-panel-scroll-content" ref={scrollContentRef}>
            <div className="git-panel-empty">
              <p>{t('empty.notRepoSession')}</p>
            </div>
          </div>
        </div>
      </aside>
    )
  }

  if (!status) {
    return (
      <aside className="git-panel" role="region" aria-label={t('panel.aria')}>
        <header className="git-panel-header" key="header">
          <span className="git-panel-branch"><IconGitBranch size={14} /> …</span>
          <span className="git-panel-spacer" />
          <HoverHint label={t('action.close')} side="bottom">
            <button className="git-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
          </HoverHint>
        </header>
        <div className="git-panel-scroll" key="scroll" ref={scrollRefMerged}>
          <div className="git-panel-scroll-content" ref={scrollContentRef}>
            <div className="git-panel-empty">
              <p>{t('empty.loadingStatus')}</p>
            </div>
          </div>
        </div>
      </aside>
    )
  }

  // ── Repo state ──────────────────────────────────────────────────
  // Aggregate line-change totals across every changed file. Staged and
  // unstaged are separate diffs, so a file that's both staged AND further
  // modified contributes from both buckets — that matches what the user
  // sees if they expand each section. Untracked files have no diff counts.
  const totals = sumChanges([...status.staged, ...status.unstaged])

  // ── Filter + keyboard selection ───────────────────────────────────
  const filterQ = filter.trim().toLowerCase()
  const matchesFilter = (path: string) => !filterQ || path.toLowerCase().includes(filterQ)

  const unstagedVisible = status.unstaged.filter((f) => matchesFilter(f.path))
  const stagedVisible = status.staged.filter((f) => matchesFilter(f.path))
  const untrackedVisible = status.untracked.filter((f) => matchesFilter(f.path))

  type Selectable =
    | { kind: 'unstaged' | 'staged' | 'untracked'; file: GitFileEntry }
    | { kind: 'commit-file'; file: GitRangeFile; commitHash: string }

  // The keyboard list must see the expanded commit's file rows as soon as
  // they land: the cache is written from CommitRow's effect (a child state
  // update) which does NOT re-render GitPanel, so a render-captured array
  // would keep them unreachable until an unrelated state change. Rebuild
  // from the live Map — the three worktree lists only change on a
  // re-render anyway, so closing over them is safe.
  function buildSelectable(): Selectable[] {
    const rows: Selectable[] = [
      ...unstagedVisible.map((file) => ({ kind: 'unstaged' as const, file })),
      ...stagedVisible.map((file) => ({ kind: 'staged' as const, file })),
      ...untrackedVisible.map((file) => ({ kind: 'untracked' as const, file })),
    ]
    if (expandedCommit) {
      const commitFiles = commitFileCache.get(expandedCommit)?.files ?? []
      for (const file of commitFiles) {
        rows.push({ kind: 'commit-file', file, commitHash: expandedCommit })
      }
    }
    return rows
  }
  const selectable = buildSelectable()
  const selIdx = Math.min(selectedIdx, Math.max(selectable.length - 1, 0))
  const selected = selectable[selIdx]

  // ↑↓ moves the selection highlight; s/u/x stage/unstage/discard the
  // selected row (x is confirm-gated); Enter toggles the row's diff via
  // the existing toggle button. Guarded so typing in the filter input or
  // commit textarea never triggers these.
  function handleKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    const target = e.target as HTMLElement
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    // Live rebuild (see buildSelectable) — the commit's files may have
    // landed in the cache since this render.
    const rows = buildSelectable()
    if (rows.length === 0) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setSelectedIdx((i) => Math.min(i + 1, rows.length - 1)); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); setSelectedIdx((i) => Math.max(i - 1, 0)); return }
    const curIdx = Math.min(selectedIdx, Math.max(rows.length - 1, 0))
    const selected = rows[curIdx]
    if (!selected) return
    // s/u/x mutate the working tree — inert on read-only commit file rows.
    if ((e.key === 's' || e.key === 'u' || e.key === 'x') && isWriteKeyInert(selected.kind)) return
    if (e.key === 's') {
      e.preventDefault()
      if (selected.kind !== 'staged') void runOp(tRuntime('git.action.stage'), () => writeOps.stage([selected.file.path]))
    } else if (e.key === 'u') {
      e.preventDefault()
      if (selected.kind === 'staged') void runOp(tRuntime('git.action.unstage'), () => writeOps.unstage([selected.file.path]))
    } else if (e.key === 'x') {
      e.preventDefault()
      const untracked = selected.kind === 'untracked'
      askThenRun(
        {
          title: untracked ? t('confirm.deleteUntracked.title') : t('confirm.discardChanges.title'),
          message: untracked
            ? (
              <>
                <p>{t('confirm.deleteUntracked.remove')} <code>{selected.file.path}</code> {t('confirm.fromDisk')}</p>
                <p><strong>{t('confirm.untrackedWarning')}</strong></p>
              </>
            )
            : t('confirm.discardPath', { path: selected.file.path }),
          confirmLabel: untracked ? t('confirm.deleteFile') : t('confirm.discard'),
          destructive: true,
        },
        () => writeOps.discard([selected.file.path], untracked),
        untracked ? tRuntime('git.action.delete') : tRuntime('git.action.discard'),
      )
    } else if (e.key === 'Enter') {
      e.preventDefault()
      panelRef.current?.querySelector<HTMLButtonElement>('.git-file-row.selected .git-file-row-toggle')?.click()
    }
  }

  // Section action helpers — each builds a Promise then routes errors to
  // the toast or, for destructive ones, to a ConfirmDialog.
  function stageAll(files: GitFileEntry[]) {
    if (files.length === 0) return
    void runOp(tRuntime('git.action.stageAll'), () => writeOps.stage(files.map((f) => f.path)))
  }
  function unstageAll(files: GitFileEntry[]) {
    if (files.length === 0) return
    void runOp(tRuntime('git.action.unstageAll'), () => writeOps.unstage(files.map((f) => f.path)))
  }
  function discardAllUnstaged(files: GitFileEntry[]) {
    if (files.length === 0) return
    askThenRun(
      {
        title: t('confirm.discardAll.title'),
        message: t('confirm.discardAllPlugin', { count: files.length }),
        confirmLabel: t('confirm.discard'),
        destructive: true,
      },
      () => writeOps.discard(files.map((f) => f.path), false),
      tRuntime('git.action.discard'),
    )
  }

  return (
    <aside className="git-panel" role="region" aria-label={t('panel.aria')} ref={panelRef} tabIndex={-1} onKeyDown={handleKeyDown}>
      <header className="git-panel-header" key="header">
        <HoverHint label={status.upstream ? `${t('status.tracking')} ${status.upstream}` : t('status.noUpstream')} side="bottom">
          <span className="git-panel-branch">
            <IconGitBranch size={14} /> {status.detached ? t('status.detached') : (status.branch ?? t('status.unknown'))}
          </span>
        </HoverHint>
        {(status.upstream || status.ahead > 0 || status.behind > 0) && (
          <span className="git-panel-sync-group">
            {(status.ahead > 0 || status.behind > 0) && (
              <HoverHint label={t('status.aheadBehind', { ahead: status.ahead, behind: status.behind })} side="bottom">
                <span className="git-panel-syncs">
                  {status.ahead > 0 && <span className="git-panel-sync-up"><IconArrowUp size={12} />{status.ahead}</span>}
                  {status.behind > 0 && <span className="git-panel-sync-down"><IconArrowDown size={12} />{status.behind}</span>}
                </span>
              </HoverHint>
            )}
            {status.upstream && (
              <span className="git-panel-sync-actions">
                {status.behind > 0 && (
                  <HoverHint label={t('status.pullFastForward')} side="bottom">
                    <button
                      className="git-panel-icon-btn"
                      disabled={writeOps.busyOps.has('pull') || writeOps.busyOps.has('push')}
                      onClick={(e) => {
                        e.preventDefault()
                        void runOp(tRuntime('git.action.pull'), async () => {
                          const result = await writeOps.pull()
                          if (!result.updated) toast.success(tRuntime('git.alreadyUpToDate'))
                        })
                      }}
                      aria-label={t('status.pullAria')}
                    >
                      <IconArrowDown size={14} />
                    </button>
                  </HoverHint>
                )}
                {status.ahead > 0 && (
                  <HoverHint label={t('status.pushRemote')} side="bottom">
                    <button
                      className="git-panel-icon-btn"
                      disabled={writeOps.busyOps.has('pull') || writeOps.busyOps.has('push')}
                      onClick={(e) => {
                        e.preventDefault()
                        void runOp(tRuntime('git.action.push'), () => writeOps.push())
                      }}
                      aria-label={t('status.pushRemote')}
                    >
                      <IconArrowUp size={14} />
                    </button>
                  </HoverHint>
                )}
              </span>
            )}
          </span>
        )}
        <span className="git-panel-spacer" />
        {(totals.insertions > 0 || totals.deletions > 0) && (
          <HoverHint
            label={t('status.changeSummary', {
              insertions: `+${totals.insertions}`,
              deletions: `−${totals.deletions}`,
            })}
            side="bottom"
          >
            <span className="git-panel-total-changes">
              {totals.insertions > 0 && <span className="git-file-additions">+{totals.insertions}</span>}
              {totals.deletions > 0 && <span className="git-file-deletions">−{totals.deletions}</span>}
            </span>
          </HoverHint>
        )}
        <HoverHint label={loading ? t('action.refreshing') : t('action.refresh')} side="bottom">
          <button
            className="git-panel-icon-btn"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('action.refresh')}
          >
            {loading ? <IconLoader size={14} className="git-panel-spin" /> : <IconRefresh size={14} />}
          </button>
        </HoverHint>
        <HoverHint label={t('action.close')} side="bottom">
          <button className="git-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
        </HoverHint>
      </header>

      {totalFiles > 0 && (
        <div className="git-panel-filter-bar" key="filter">
          <IconSearch size={14} />
          <input
            type="text"
            className="git-panel-filter-input"
            aria-label={t('filter.aria')}
            placeholder={t('filter.placeholder')}
            value={filter}
            onChange={(e) => { setFilter(e.target.value); setSelectedIdx(0) }}
          />
          {filter && (
            <button className="git-panel-icon-btn" onClick={() => setFilter('')} aria-label={t('filter.clear')}><IconX size={12} /></button>
          )}
        </div>
      )}

      {inProgress && (
        <div className="git-panel-banner" key="banner" role="alert">
          <span className="u-inline-flex u-items-center u-gap-1"><IconAlertTriangle size={12} /> {t('status.inProgress', { state: status.state })}</span>
          <span className="git-panel-spacer" />
          {status.state === 'merging' && (
            <button
              className="btn btn-danger git-banner-action"
              onClick={() =>
                askThenRun(
                  {
                    title: t('confirm.abortMerge.title'),
                    message: t('confirm.abortMerge.message'),
                    confirmLabel: t('confirm.abortMerge.label'),
                    destructive: true,
                  },
                  () => writeOps.abortMerge(),
                  tRuntime('git.action.abortMerge'),
                )
              }
            >{t('confirm.abortMerge.label')}</button>
          )}
          {status.state === 'rebasing' && (
            <button
              className="btn btn-danger git-banner-action"
              onClick={() =>
                askThenRun(
                  {
                    title: t('confirm.abortRebase.title'),
                    message: t('confirm.abortRebase.message'),
                    confirmLabel: t('confirm.abortRebase.label'),
                    destructive: true,
                  },
                  () => writeOps.abortRebase(),
                  tRuntime('git.action.abortRebase'),
                )
              }
            >{t('confirm.abortRebase.label')}</button>
          )}
        </div>
      )}

      <div className="git-panel-scroll" key="scroll" ref={scrollRefMerged}>
      <div className="git-panel-scroll-content" ref={scrollContentRef}>
      {/* Section order: Changes (unstaged) is what the user is iterating
          on, so it sits at the top. Staged sits next — the holding pen
          on the way to commit. Untracked is collapsed by default;
          new files only matter once the user wants to add them. */}
      <Section
        title={t('section.changes')}
        count={status.unstaged.length}
        changeTotals={sumChanges(status.unstaged)}
        defaultOpen={status.unstaged.length > 0}
        actions={status.unstaged.length > 0 ? (
          <>
            <button
              className="git-section-action"
              onClick={(e) => { e.preventDefault(); stageAll(status.unstaged) }}
              disabled={writeOps.busyOps.size > 0}
            >{t('action.stageAll')}</button>
            <button
              className="git-section-action danger"
              onClick={(e) => { e.preventDefault(); discardAllUnstaged(status.unstaged) }}
              disabled={writeOps.busyOps.size > 0}
            >{t('action.discardAll')}</button>
          </>
        ) : null}
      >
        {status.unstaged.length === 0 ? (
          <EmptyHint>{t('empty.noUnstaged')}</EmptyHint>
        ) : unstagedVisible.length === 0 ? (
          <EmptyHint>{t('empty.noMatches')}</EmptyHint>
        ) : (
          unstagedVisible.map((f, idx) => (
            <FileRow
              key={'u:' + f.path}
              file={f}
              sessionId={sessionId}
              cwd={diffBase}
              staged={false}
              selected={selected?.kind === 'unstaged' && selected.file.path === f.path}
              selectIndex={idx}
              onSelect={selectRow}
              writeOps={writeOps}
              onError={(label, err) => toast.error(`${label}: ${err}`)}
              askConfirm={askThenRun}
              onOpenFile={handleOpenFile}
              onOpenDiff={handleOpenDiff}
            />
          ))
        )}
      </Section>

      <Section
        title={t('section.staged')}
        count={status.staged.length}
        changeTotals={sumChanges(status.staged)}
        defaultOpen={status.staged.length > 0}
        actions={status.staged.length > 0 ? (
          <button
            className="git-section-action"
            onClick={(e) => { e.preventDefault(); unstageAll(status.staged) }}
            disabled={writeOps.busyOps.size > 0}
          >{t('action.unstageAll')}</button>
        ) : null}
      >
        {status.staged.length === 0 ? (
          <EmptyHint>{t('empty.noStaged')}</EmptyHint>
        ) : stagedVisible.length === 0 ? (
          <EmptyHint>{t('empty.noMatches')}</EmptyHint>
        ) : (
          stagedVisible.map((f, idx) => (
            <FileRow
              key={'s:' + f.path}
              file={f}
              sessionId={sessionId}
              cwd={diffBase}
              staged
              selected={selected?.kind === 'staged' && selected.file.path === f.path}
              selectIndex={unstagedVisible.length + idx}
              onSelect={selectRow}
              writeOps={writeOps}
              onError={(label, err) => toast.error(`${label}: ${err}`)}
              askConfirm={askThenRun}
              onOpenFile={handleOpenFile}
              onOpenDiff={handleOpenDiff}
            />
          ))
        )}
      </Section>

      <Section
        title={t('section.untracked')}
        count={status.untracked.length}
        defaultOpen={false}
        actions={status.untracked.length > 0 ? (
          <button
            className="git-section-action"
            onClick={(e) => { e.preventDefault(); stageAll(status.untracked) }}
            disabled={writeOps.busyOps.size > 0}
          >{t('action.stageAll')}</button>
        ) : null}
      >
        {status.untracked.length === 0 ? (
          <EmptyHint>{t('empty.noUntracked')}</EmptyHint>
        ) : untrackedVisible.length === 0 ? (
          <EmptyHint>{t('empty.noMatches')}</EmptyHint>
        ) : (
          untrackedVisible.map((f, idx) => (
            <UntrackedRow
              key={'?:' + f.path}
              file={f}
              selected={selected?.kind === 'untracked' && selected.file.path === f.path}
              selectIndex={unstagedVisible.length + stagedVisible.length + idx}
              onSelect={selectRow}
              writeOps={writeOps}
              onError={(label, err) => toast.error(`${label}: ${err}`)}
              askConfirm={askThenRun}
              onOpenFile={handleOpenFile}
            />
          ))
        )}
      </Section>

      <BranchesSection
        cwd={cwd}
        sessionId={sessionId}
        currentBranch={status.detached ? null : status.branch}
        writeOps={writeOps}
        onError={(label, err) => toast.error(`${label}: ${err}`)}
        askConfirm={askThenRun}
      />

      <StashesSection
        cwd={cwd}
        sessionId={sessionId}
        writeOps={writeOps}
        onError={(label, err) => toast.error(`${label}: ${err}`)}
        askConfirm={askThenRun}
      />

      <RemoteSection
        writeOps={writeOps}
        onError={(label, err) => toast.error(`${label}: ${err}`)}
        askConfirm={askThenRun}
      />

      <WorktreesSection
        status={status}
        cwd={cwd}
        writeOps={writeOps}
        onRefresh={onRefresh}
        onError={(label, err) => toast.error(`${label}: ${err}`)}
        askConfirm={askThenRun}
      />

      <Section title={t('section.recentCommits')} count={null} defaultOpen={false}>
        <CommitList
          sessionId={sessionId}
          cwd={cwd}
          expandedCommit={expandedCommit}
          onToggleCommit={toggleCommit}
          commitFileCache={commitFileCache}
          selectedPath={selected?.kind === 'commit-file' ? selected.file.path : null}
          onSelectFile={(path) => {
            const rows = buildSelectable()
            const i = rows.findIndex((s) => s.kind === 'commit-file' && s.file.path === path)
            if (i >= 0) setSelectedIdx(i)
          }}
        />
      </Section>
      </div>
      </div>

      <CommitBar
        key="commit"
        canAmend={true}
        stagedCount={status.staged.length}
        hasStaged={status.staged.length > 0}
        commit={writeOps.commit}
        generateCommitMessage={writeOps.generateCommitMessage}
        busy={writeOps.busyOps.has('commit') || writeOps.busyOps.has('commit:amend')}
        generateBusy={writeOps.busyOps.has('commit-message')}
        message={commitMessage}
        setMessage={setCommitMessage}
        readOnlySelection={selected?.kind === 'commit-file'}
        onError={(err) => toast.error(tRuntime('git.commitFailed', { message: String(err) }))}
        askConfirm={askThenRun}
      />

      <AnimatePresence key="confirm-presence">
        {confirm && (
          <ConfirmDialog
            key="confirm"
            title={confirm.title}
            message={confirm.message}
            confirmLabel={confirm.confirmLabel}
            destructive={confirm.destructive}
            busy={confirmBusy}
            onConfirm={confirm.onConfirm}
            onCancel={() => { if (!confirmBusy) setConfirm(null) }}
          />
        )}
      </AnimatePresence>

      </aside>
  )
})

// ── Section wrapper using native <details>/<summary> ──────────────────

