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
import { useGitDiff, useGitLog, useGitBranches, useGitStashes, gitDiffQuery } from '../hooks/useGitStatus'
import { useGitWrite } from '../hooks/useGitWrite'
import { api } from '../hooks/useApi'
import { ConfirmDialog } from './ConfirmDialog'
import { fileResource, diffResource } from '../../shared/resource-address'
import { resolveAbsolutePath } from '../utils/paths'
import { useOpenResource } from '../resources/context'
import { GitFileRow } from './GitFileRow'
import { CommitRow } from './GitCommitRows'
import { isWriteKeyInert } from './git-keyboard'
import { AnimatedDetails } from './AnimatedCollapse'
import { HoverHint } from './HoverHint'
import { IconX, IconSparkles, IconChevronRight, IconCheck, IconAlertTriangle, IconRefresh, IconLoader, IconGitBranch, IconArrowUp, IconArrowDown, IconRotateCcw, IconSearch } from './icons/ToolIcons'
import { Skeleton } from './Skeleton'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { AnimatePresence } from 'motion/react'
import type {
  GitCommitResponse,
  GitDiff,
  GitFileEntry,
  GitRangeFile,
  GitStatus,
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

/** Aggregate insertion/deletion counts across a set of file entries. */
interface ChangeTotals {
  insertions: number
  deletions: number
}

/** Sum the per-file numstat counts into a single total. Files without
 *  counts (untracked, binary) contribute zero. */
function sumChanges(files: GitFileEntry[]): ChangeTotals {
  let insertions = 0
  let deletions = 0
  for (const f of files) {
    insertions += f.insertions ?? 0
    deletions += f.deletions ?? 0
  }
  return { insertions, deletions }
}

/** Illustrative stash ref (the server auto-stashes to stash@{0}). */
const STASH_REF = 'stash@{0}'

/** Sibling-worktree path helpers (`<dir>-<name>` next to the session dir). */
function parentOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (idx > 0) return path.slice(0, idx)
  return idx === 0 ? '/' : path
}

function baseNameOf(path: string): string {
  const idx = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return idx >= 0 ? path.slice(idx + 1) : path
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`
}

/** Confirmation dialog state — driven by file-row and section actions
 *  that need user sign-off before mutating. The whole structure gets
 *  cleared on confirm or cancel. */
interface ConfirmState {
  title: string
  message: React.ReactNode
  confirmLabel: string
  destructive?: boolean
  onConfirm: () => Promise<void>
}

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
          <span className="git-panel-branch"><IconGitBranch size={13} /> {t('panel.aria')}</span>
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
          <span className="git-panel-branch"><IconGitBranch size={13} /> {t('panel.aria')}</span>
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
          <span className="git-panel-branch"><IconGitBranch size={13} /> …</span>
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
            <IconGitBranch size={13} /> {status.detached ? t('status.detached') : (status.branch ?? t('status.unknown'))}
          </span>
        </HoverHint>
        {(status.upstream || status.ahead > 0 || status.behind > 0) && (
          <span className="git-panel-sync-group">
            {(status.ahead > 0 || status.behind > 0) && (
              <HoverHint label={t('status.aheadBehind', { ahead: status.ahead, behind: status.behind })} side="bottom">
                <span className="git-panel-syncs">
                  {status.ahead > 0 && <span className="git-panel-sync-up"><IconArrowUp size={11} />{status.ahead}</span>}
                  {status.behind > 0 && <span className="git-panel-sync-down"><IconArrowDown size={11} />{status.behind}</span>}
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
                      <IconArrowDown size={13} />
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
                      <IconArrowUp size={13} />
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
          <IconSearch size={13} />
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
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><IconAlertTriangle size={12} /> {t('status.inProgress', { state: status.state })}</span>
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

interface SectionProps {
  title: string
  count: number | null
  defaultOpen: boolean
  children: React.ReactNode
  /** Optional buttons rendered to the right of the section title. */
  actions?: React.ReactNode
  /** Aggregate line-change counts for this section's files, shown as a
   *  +N −M badge beside the count. Omitted for sections without diffs. */
  changeTotals?: ChangeTotals
}

function Section({ title, count, defaultOpen, children, actions, changeTotals }: SectionProps) {
  const summary = (
    <>
      <IconChevronRight size={12} className="git-panel-chevron" aria-hidden />
      <span className="git-panel-section-title">{title}</span>
      {changeTotals && (changeTotals.insertions > 0 || changeTotals.deletions > 0) && (
        <span className="git-section-change-totals">
          {changeTotals.insertions > 0 && <span className="git-file-additions">+{changeTotals.insertions}</span>}
          {changeTotals.deletions > 0 && <span className="git-file-deletions">-{changeTotals.deletions}</span>}
        </span>
      )}
      {count !== null && <span className="git-panel-section-count">{count}</span>}
      {actions && (
        // Stop the click from bubbling into <summary> (which would
        // toggle the section). The outer wrapper preserves the
        // grid-end alignment.
        <span
          className="git-panel-section-actions"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {actions}
        </span>
      )}
    </>
  )

  return (
    <AnimatedDetails
      className="git-panel-section"
      defaultOpen={defaultOpen}
      summary={summary}
      contentClassName="git-panel-section-body"
    >
      {children}
    </AnimatedDetails>
  )
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return <div className="git-panel-section-empty">{children}</div>
}

// ── File rows ─────────────────────────────────────────────────────────

interface FileRowProps {
  file: GitFileEntry
  sessionId: string
  cwd: string | undefined
  staged: boolean
  /** Whether this row is the current keyboard-selection target. */
  selected: boolean
  /** Flattened index of this row in the keyboard-selection list. */
  selectIndex: number
  /** Move the keyboard selection to a flattened row index. */
  onSelect: (index: number) => void
  writeOps: ReturnType<typeof useGitWrite>
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
  /** Open the file's current content in the read-only viewer. */
  onOpenFile: (path: string) => void
  /** Open the row's diff as a resource preview. */
  onOpenDiff: (path: string, staged: boolean) => void
}

const FileRow = memo(function FileRow({ file, sessionId, cwd, staged, selected, selectIndex, onSelect, writeOps, onError, askConfirm, onOpenFile, onOpenDiff }: FileRowProps) {
  const t = useT('git')
  const tRuntime = useT('runtime')
  // The diff fetch is armed on the first open attempt — GitFileRow calls
  // onFetchStart from its deferred-open toggle. The diff endpoint is one
  // git invocation per file, so we don't spend the request until the user
  // has actually asked for the row.
  const [fetchStarted, setFetchStarted] = useState(false)
  const { data: diff, loading, error } = useGitDiff(cwd, sessionId, file.path, staged, fetchStarted)
  const handleFetchStart = useCallback(() => setFetchStarted(true), [])
  // Collapse exit completes → drop the latch so a later reopen re-fetches
  // instead of showing a stale worktree diff (the pre-refactor
  // onExitComplete={() => setRenderDiff(false)}).
  const handleFetchReset = useCallback(() => setFetchStarted(false), [])

  const stageBusy = writeOps.busyOps.has(`stage:${file.path}`)
  const unstageBusy = writeOps.busyOps.has(`unstage:${file.path}`)
  const discardBusy = writeOps.busyOps.has(`discard:${file.path}`)
  const anyBusy = stageBusy || unstageBusy || discardBusy

  // Full-diff escape hatch for a truncated preview (see DiffView's marker).
  // fetchFullText is stable for a given row so FullDiffViewer's open-effect
  // can't refetch on unrelated GitPanel re-renders.
  const fetchFullText = useCallback((signal?: AbortSignal): Promise<string> => {
    // Loud, not a silent fallback: the button only renders once a preview
    // diff loaded, and useGitDiff never loads one without a cwd — so a
    // missing cwd here is a real invariant break that must surface.
    if (!cwd) throw new Error('viewing a full diff requires a cwd')
    return api.get<GitDiff>(gitDiffQuery(sessionId, file.path, staged, { full: true }), { signal }).then((d) => d.text)
  }, [cwd, sessionId, file.path, staged])

  return (
    <GitFileRow
      status={file.status}
      path={file.path}
      renamedFrom={file.renamedFrom}
      insertions={file.insertions}
      deletions={file.deletions}
      selected={selected}
      onSelect={() => onSelect(selectIndex)}
      fetchStarted={fetchStarted}
      onFetchStart={handleFetchStart}
      onFetchReset={handleFetchReset}
      diff={{ data: diff, loading, error }}
      fetchFullText={fetchFullText}
      onOpenDiff={onOpenDiff}
      staged={staged}
      actions={(
        <>
          <HoverHint label={t('row.viewFile')} side="left">
            <button
              type="button"
              className="git-action-btn"
              aria-label={t('row.viewFile')}
              onClick={(e) => { e.stopPropagation(); onOpenFile(file.path) }}
            ><IconSearch size={13} /></button>
          </HoverHint>
          {staged ? (
            <HoverHint label={t('action.unstage')} side="left">
              <button
                type="button"
                className="git-action-btn"
                aria-label={t('action.unstage')}
                disabled={anyBusy}
                onClick={async () => {
                  try { await writeOps.unstage([file.path]) } catch (e) { onError(t('action.unstage'), (e as Error).message) }
                }}
              >−</button>
            </HoverHint>
          ) : (
            <>
              <HoverHint label={t('action.stage')} side="left">
                <button
                  type="button"
                  className="git-action-btn"
                  aria-label={t('action.stage')}
                  disabled={anyBusy}
                  onClick={async () => {
                    try { await writeOps.stage([file.path]) } catch (e) { onError(t('action.stage'), (e as Error).message) }
                  }}
                >+</button>
              </HoverHint>
              <HoverHint label={t('row.discardChanges')} side="left">
                <button
                  type="button"
                  className="git-action-btn danger"
                  aria-label={t('row.discardChanges')}
                  disabled={anyBusy}
                  onClick={() =>
                    askConfirm(
                      {
                        title: t('confirm.discardChanges.title'),
                        message: (
                          t('confirm.discardPath', { path: file.path })
                        ),
                        confirmLabel: t('confirm.discard'),
                        destructive: true,
                      },
                      () => writeOps.discard([file.path], false),
                      tRuntime('git.action.discard'),
                    )
                  }
                >
                  <IconRotateCcw size={12} />
                </button>
              </HoverHint>
            </>
          )}
        </>
      )}
    />
  )
}, (prev, next) => {
  // Custom comparator: skip re-render when only writeOps reference changed
  // but the file's busy state is the same.
  if (prev.file !== next.file || prev.cwd !== next.cwd || prev.staged !== next.staged || prev.selected !== next.selected || prev.selectIndex !== next.selectIndex || prev.onSelect !== next.onSelect) return false
  const path = prev.file.path
  const prevBusy = prev.writeOps.busyOps.has(`stage:${path}`) || prev.writeOps.busyOps.has(`unstage:${path}`) || prev.writeOps.busyOps.has(`discard:${path}`)
  const nextBusy = next.writeOps.busyOps.has(`stage:${path}`) || next.writeOps.busyOps.has(`unstage:${path}`) || next.writeOps.busyOps.has(`discard:${path}`)
  return prevBusy === nextBusy
})

interface UntrackedRowProps {
  file: GitFileEntry
  /** Whether this row is the current keyboard-selection target. */
  selected: boolean
  /** Flattened index of this row in the keyboard-selection list. */
  selectIndex: number
  /** Move the keyboard selection to a flattened row index. */
  onSelect: (index: number) => void
  writeOps: ReturnType<typeof useGitWrite>
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
  /** Open the file's current content in the read-only viewer. */
  onOpenFile: (path: string) => void
}

function UntrackedRow({ file, selected, selectIndex, onSelect, writeOps, onError, askConfirm, onOpenFile }: UntrackedRowProps) {
  const t = useT('git')
  const tRuntime = useT('runtime')
  const stageBusy = writeOps.busyOps.has(`stage:${file.path}`)
  const discardBusy = writeOps.busyOps.has(`discard:${file.path}`)
  const anyBusy = stageBusy || discardBusy
  return (
    <div className={`git-file-row untracked ${selected ? 'selected' : ''}`}>
      <div className="git-file-row-line" onClick={() => onSelect(selectIndex)}>
        <HoverHint label={t('row.untrackedFile', { path: file.path })} side="bottom" align="start">
          <span className="git-file-row-toggle untracked-static">
            <span className="git-file-status status-?">?</span>
            <span className="git-file-path">
              {file.path}
            </span>
          </span>
        </HoverHint>
        <div className="git-file-actions">
          <HoverHint label={t('row.viewFile')} side="left">
            <button
              type="button"
              className="git-action-btn"
              aria-label={t('row.viewFile')}
              onClick={(e) => { e.stopPropagation(); onOpenFile(file.path) }}
            ><IconSearch size={13} /></button>
          </HoverHint>
          <HoverHint label={t('action.stage')} side="left">
            <button
              type="button"
              className="git-action-btn"
              aria-label={t('action.stage')}
              disabled={anyBusy}
              onClick={async () => {
                try { await writeOps.stage([file.path]) } catch (e) { onError(t('action.stage'), (e as Error).message) }
              }}
            >+</button>
          </HoverHint>
          <HoverHint label={t('row.deleteFromDisk')} side="left">
          <button
            type="button"
            className="git-action-btn danger"
            aria-label={t('row.deleteFromDisk')}
            disabled={anyBusy}
            onClick={() =>
              askConfirm(
                {
                  title: t('confirm.deleteUntracked.title'),
                  message: (
                    <>
                      <p>{t('confirm.deleteUntracked.remove')} <code>{file.path}</code> {t('confirm.fromDisk')}</p>
                      <p><strong>{t('confirm.untrackedWarning')}</strong></p>
                    </>
                  ),
                  confirmLabel: t('confirm.deleteFile'),
                  destructive: true,
                },
                () => writeOps.discard([file.path], true),
                tRuntime('git.action.delete'),
              )
            }
          ><IconX size={14} /></button>
          </HoverHint>
        </div>
      </div>
    </div>
  )
}

// ── Commit bar (sticky footer) ────────────────────────────────────────

interface CommitBarProps {
  canAmend: boolean
  /** Staged file count — the commit button's plural label. */
  stagedCount: number
  /** Whether anything is currently staged. Drives the Generate button's
   *  disabled state — the AI message is only meaningful when there's
   *  a staged diff to summarise; an empty staged area would 400 from
   *  the server and confuse the user. */
  hasStaged: boolean
  commit: ReturnType<typeof useGitWrite>['commit']
  generateCommitMessage: ReturnType<typeof useGitWrite>['generateCommitMessage']
  busy: boolean
  generateBusy: boolean
  message: string
  setMessage: (m: string) => void
  /** True when the keyboard selection is a read-only commit file row — the
   *  footer hint then drops the s/u/x verbs. */
  readOnlySelection: boolean
  onError: (err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
}

function CommitBar({
  canAmend,
  stagedCount,
  hasStaged,
  commit,
  generateCommitMessage,
  busy,
  generateBusy,
  message,
  setMessage,
  readOnlySelection,
  onError,
  askConfirm,
}: CommitBarProps) {
  const t = useT('git')
  const tRuntime = useT('runtime')
  async function doCommit(amend: boolean) {
    if (!message.trim()) return
    if (!amend && !hasStaged) return
    try {
      await commit(message, amend)
      setMessage('')
    } catch (e) {
      onError((e as Error).message)
    }
  }

  async function doGenerate() {
    try {
      const r = await generateCommitMessage()
      setMessage(r.message)
      if (r.fallback) {
        onError(t('commit.fallbackUsed'))
      }
    } catch (e) {
      onError((e as Error).message)
    }
  }

  return (
    <footer className="git-commit-footer">
      <textarea
        className="git-commit-textarea"
        aria-label={t('commit.aria')}
        placeholder={t('commit.placeholder')}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        rows={2}
        disabled={busy}
        onKeyDown={(e) => {
          // Cmd/Ctrl+Enter submits, mirroring the composer pattern.
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy) {
            e.preventDefault()
            void doCommit(false)
          }
        }}
      />
      <div className="git-commit-actions">
        <HoverHint
          label={
            hasStaged ? t('commit.generateHint') : t('commit.generateDisabledHint')
          }
          side="top"
        >
          <button
            type="button"
            className="btn"
            disabled={generateBusy || busy || !hasStaged}
            onClick={(e) => { e.preventDefault(); void doGenerate() }}
          >
            {generateBusy ? '…' : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><IconSparkles size={12} /> {t('commit.generate')}</span>}
          </button>
        </HoverHint>
        {canAmend && (
          <button
            type="button"
            className="btn"
            disabled={busy || !message.trim()}
            onClick={() =>
              askConfirm(
                {
                  title: t('confirm.amend.title'),
                  message: (
                    <>
                      <p>
                        {t('confirm.amend.messagePrefix')}{' '}
                        {message.trim() ? t('confirm.amend.newMessage') : t('confirm.amend.existingMessage')}
                      </p>
                      <p>{t('confirm.amend.warning')}</p>
                    </>
                  ),
                  confirmLabel: t('confirm.amend.label'),
                  destructive: false,
                },
                () => doCommit(true),
                tRuntime('git.action.amend'),
              )
            }
          >{t('commit.amendLast')}</button>
        )}
        <span className="git-commit-hint" aria-hidden>
          {readOnlySelection ? t('commit.hint') : t('commit.writeHint')}
        </span>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !message.trim() || !hasStaged}
          onClick={() => doCommit(false)}
        >{stagedCount > 0 ? t.plural('commit.commitFiles', stagedCount, { count: stagedCount }) : t('commit.commit')}</button>
      </div>
    </footer>
  )
}

// ── Branches section ─────────────────────────────────────────────────

interface BranchesSectionProps {
  cwd: string | undefined
  sessionId: string
  currentBranch: string | null
  writeOps: ReturnType<typeof useGitWrite>
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
}

function BranchesSection({ cwd, sessionId, currentBranch, writeOps, onError, askConfirm }: BranchesSectionProps) {
  const t = useT('git')
  const [open, setOpen] = useState(false)
  const branches = useGitBranches(cwd, sessionId, open)
  const [newBranchOpen, setNewBranchOpen] = useState(false)
  const [newName, setNewName] = useState('')

  /** Try checkout. On 409 (uncommitted-changes conflict), prompt for
   *  auto-stash. Other errors land in the toast. */
  async function tryCheckout(name: string) {
    try {
      await writeOps.checkout(name, false)
    } catch (e) {
      const err = e as Error & { status?: number }
      if (err.status === 409) {
        askConfirm(
          {
            title: t('confirm.checkout.title'),
            message: (
              <>
                <p>{t('confirm.checkout.messagePrefix')} <code>{name}</code> {t('confirm.checkout.messageSuffix')}</p>
                <p>{t('confirm.checkout.autoStashPrefix')} <code>{STASH_REF}</code>.</p>
              </>
            ),
            confirmLabel: t('confirm.checkout.autoStashLabel'),
            destructive: false,
          },
          () => writeOps.checkout(name, true),
          `${t('action.checkout')} ${name}`,
        )
      } else {
        onError(`Checkout ${name}`, err.message)
      }
    }
  }

  async function createNewBranch(checkout: boolean) {
    if (!newName.trim()) return
    try {
      await writeOps.createBranch(newName.trim(), checkout)
      setNewName('')
      setNewBranchOpen(false)
    } catch (e) {
      const err = e as Error & { status?: number }
      if (checkout && err.status === 409) {
        askConfirm(
          {
            title: t('confirm.createBranch.title'),
            message: (
              <>
                <p>{t('confirm.createBranch.messagePrefix')} <code>{newName.trim()}</code> {t('confirm.createBranch.messageSuffix')}</p>
                <p>{t('confirm.createBranch.autoStashPrefix')} <code>{STASH_REF}</code>.</p>
              </>
            ),
            confirmLabel: t('confirm.createBranch.autoStashLabel'),
            destructive: false,
          },
          async () => {
            await writeOps.createBranch(newName.trim(), true, true)
            setNewName('')
            setNewBranchOpen(false)
          },
          `${t('branches.create')} ${newName.trim()}`,
        )
      } else {
        onError(t('branches.create'), err.message)
      }
    }
  }

  return (
    <AnimatedDetails
      className="git-panel-section"
      open={open}
      onOpenChange={setOpen}
      summary={(
        <>
        <span className="git-panel-section-title">{t('section.branches')}</span>
        <span
          className="git-panel-section-actions"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="git-section-action"
            onClick={(e) => { e.preventDefault(); setNewBranchOpen((v) => !v) }}
          >{t('branches.new')}</button>
        </span>
        </>
      )}
    >
      <div className="git-panel-section-body">
        {newBranchOpen && (
          <div className="git-new-branch-form">
            <input
              type="text"
              className="git-new-branch-input"
              aria-label={t('branches.newAria')}
              placeholder={t('branches.placeholder')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); void createNewBranch(true) }
                if (e.key === 'Escape') { e.preventDefault(); setNewBranchOpen(false); setNewName('') }
              }}
            />
            <button
              className="btn btn-primary"
              disabled={!newName.trim() || writeOps.busyOps.size > 0}
              onClick={() => createNewBranch(true)}
            >{t('branches.createCheckout')}</button>
            <button
              className="btn"
              disabled={!newName.trim() || writeOps.busyOps.size > 0}
              onClick={() => createNewBranch(false)}
            >{t('branches.create')}</button>
          </div>
        )}
        {branches.loading && <Skeleton rows={3} className="git-section-skeleton" />}
        {branches.error && <div className="git-section-empty git-commits-error">{branches.error}</div>}
        {branches.data && branches.data.length === 0 && (
          <div className="git-section-empty">{t('empty.noBranches')}</div>
        )}
        {branches.data && branches.data.map((b) => {
          const isCurrent = b.name === currentBranch
          const busy = writeOps.busyOps.has(`checkout:${b.name}`)
          return (
            <HoverHint
              key={b.name}
              label={b.upstream ? `${t('branches.tracks')} ${b.upstream}` : t('branches.noUpstream')}
              side="top"
            >
              <button
                type="button"
                className={`git-branch-row ${isCurrent ? 'current' : ''}`}
                disabled={isCurrent || busy}
                onClick={() => tryCheckout(b.name)}
              >
                <span className="git-branch-mark">{isCurrent ? <IconCheck size={12} /> : ' '}</span>
                <span className="git-branch-name">{b.name}</span>
                {b.upstream && <span className="git-branch-upstream">→ {b.upstream}</span>}
              </button>
            </HoverHint>
          )
        })}
      </div>
    </AnimatedDetails>
  )
}

// ── Stashes section ──────────────────────────────────────────────────

interface StashesSectionProps {
  cwd: string | undefined
  sessionId: string
  writeOps: ReturnType<typeof useGitWrite>
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
}

function StashesSection({ cwd, sessionId, writeOps, onError, askConfirm }: StashesSectionProps) {
  const t = useT('git')
  const [open, setOpen] = useState(false)
  const stashes = useGitStashes(cwd, sessionId, open)

  return (
    <AnimatedDetails
      className="git-panel-section"
      open={open}
      onOpenChange={setOpen}
      summary={(
        <>
        <span className="git-panel-section-title">{t('section.stashes')}</span>
        <span className="git-panel-section-count">{stashes.data?.length ?? '·'}</span>
        <span
          className="git-panel-section-actions"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            className="git-section-action"
            disabled={writeOps.busyOps.size > 0}
            onClick={async (e) => {
              e.preventDefault()
              try { await writeOps.stashCreate({ includeUntracked: true }) }
              catch (err) { onError(t('stashes.stashAll'), (err as Error).message) }
            }}
          >{t('stashes.stashAll')}</button>
        </span>
        </>
      )}
    >
      <div className="git-panel-section-body">
        {stashes.loading && <Skeleton rows={2} className="git-section-skeleton" />}
        {stashes.error && <div className="git-section-empty git-commits-error">{stashes.error}</div>}
        {stashes.data && stashes.data.length === 0 && (
          <div className="git-section-empty">{t('empty.noStashes')}</div>
        )}
        {stashes.data && stashes.data.map((s) => {
          const popBusy = writeOps.busyOps.has(`stash-pop:${s.index}`)
          const dropBusy = writeOps.busyOps.has(`stash-drop:${s.index}`)
          return (
            <div key={s.ref} className="git-stash-row">
              <code className="git-stash-ref">{s.ref}</code>
              <span className="git-stash-message">{s.message}</span>
              <div className="git-stash-actions">
                <HoverHint label={t('stashes.popHint')} side="left">
                  <button
                    className="git-action-btn"
                    disabled={popBusy || dropBusy}
                    onClick={async () => {
                      try { await writeOps.stashPop(s.index) }
                      catch (err) { onError(t('stashes.popAria'), (err as Error).message) }
                    }}
                    aria-label={t('stashes.popAria')}
                  >{t('stashes.pop')}</button>
                </HoverHint>
                <HoverHint label={t('stashes.dropHint')} side="left">
                  <button
                    className="git-action-btn danger"
                    disabled={popBusy || dropBusy}
                    onClick={() =>
                      askConfirm(
                        {
                          title: t('confirm.dropStash.title'),
                          message: t('confirm.dropStashPlugin', { ref: s.ref }),
                          confirmLabel: t('confirm.dropStash.label'),
                          destructive: true,
                        },
                        () => writeOps.stashDrop(s.index),
                        t('stashes.dropAria'),
                      )
                    }
                    aria-label={t('stashes.dropAria')}
                  >{t('stashes.drop')}</button>
                </HoverHint>
              </div>
            </div>
          )
        })}
      </div>
    </AnimatedDetails>
  )
}

// ── Remote section ────────────────────────────────────────────────────

interface RemoteSectionProps {
  writeOps: ReturnType<typeof useGitWrite>
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
}

function RemoteSection({ writeOps, onError, askConfirm }: RemoteSectionProps) {
  const t = useT('git')
  const tRuntime = useT('runtime')
  const busy = writeOps.busyOps.has('pull') || writeOps.busyOps.has('push')
  async function run(label: string, fn: () => Promise<unknown>) {
    try {
      await fn()
    } catch (err) {
      onError(label, (err as Error).message)
    }
  }
  return (
    <Section title={t('section.remote')} count={null} defaultOpen={false}>
      <div className="git-panel-section-body">
        <div className="git-new-branch-form">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void run(tRuntime('git.action.pull'), () => writeOps.pull())}
          >{t('action.pull')}</button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void run(tRuntime('git.action.push'), () => writeOps.push())}
          >{t('action.push')}</button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() =>
              askConfirm(
                {
                  title: t('confirm.forcePush.title'),
                  message: t('confirm.forcePush'),
                  confirmLabel: t('action.forcePush'),
                  destructive: true,
                },
                () => writeOps.push(true),
                t('action.forcePush'),
              )
            }
          >{t('action.forcePush')}</button>
        </div>
      </div>
    </Section>
  )
}

// ── Worktrees section ─────────────────────────────────────────────────

interface WorktreesSectionProps {
  status: GitStatus
  cwd: string | undefined
  writeOps: ReturnType<typeof useGitWrite>
  onRefresh: () => void
  onError: (label: string, err: string) => void
  askConfirm: (state: Omit<ConfirmState, 'onConfirm'>, fn: () => Promise<unknown>, errLabel: string) => void
}

function WorktreesSection({ status, cwd, writeOps, onRefresh, onError, askConfirm }: WorktreesSectionProps) {
  const t = useT('git')
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('')
  const [branchDirty, setBranchDirty] = useState(false)
  const baseDir = cwd || status.repoRoot
  const targetPath = name.trim() ? joinPath(parentOf(baseDir), `${baseNameOf(baseDir)}-${name.trim()}`) : null
  const targetBranch = branchDirty ? branch : `worktree-${name.trim() || 'name'}`

  async function run(label: string, fn: () => Promise<unknown>) {
    try {
      await fn()
      onRefresh()
    } catch (err) {
      onError(label, (err as Error).message)
    }
  }

  return (
    <AnimatedDetails
      className="git-panel-section"
      open={open}
      onOpenChange={setOpen}
      summary={(
        <>
          <span className="git-panel-section-title">{t('section.worktrees')}</span>
          <span className="git-panel-section-count">{status.linkedWorktrees.length}</span>
          <span
            className="git-panel-section-actions"
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              className="git-section-action"
              onClick={(e) => { e.preventDefault(); setOpen(true) }}
            >{t('branches.new')}</button>
            <button
              className="git-section-action danger"
              disabled={writeOps.busyOps.size > 0}
              onClick={(e) => {
                e.preventDefault()
                askConfirm(
                  {
                    title: t('confirm.pruneWorktrees.title'),
                    message: t('confirm.pruneWorktrees'),
                    confirmLabel: t('confirm.pruneWorktrees.label'),
                    destructive: true,
                  },
                  () => run(t('worktree.prune'), () => writeOps.worktreePrune()),
                  t('worktree.prune'),
                )
              }}
            >{t('worktree.prune')}</button>
          </span>
        </>
      )}
    >
      <div className="git-panel-section-body">
        {status.linkedWorktrees.map((wt) => {
          const primary = wt.path === status.repoRoot
          return (
            <div key={wt.path} className="git-stash-row">
              <code className="git-stash-ref">{primary ? '◆' : '◇'}</code>
              <span className="git-stash-message" title={wt.path}>{wt.path}</span>
              <span className="git-stash-actions">
                <span className="git-branch-upstream">{wt.branch ?? t('status.detached')}</span>
                {!primary && (
                  <HoverHint label={t('action.remove')} side="left">
                    <button
                      className="git-action-btn danger"
                      disabled={writeOps.busyOps.size > 0}
                      aria-label={t('action.remove')}
                      onClick={() =>
                        askConfirm(
                          {
                            title: t('confirm.removeWorktree.title'),
                            message: t('confirm.removeWorktree', { path: wt.path }),
                            confirmLabel: t('confirm.removeWorktree.label'),
                            destructive: true,
                          },
                          () => run(t('action.remove'), () => writeOps.worktreeRemove(wt.path)),
                          t('action.remove'),
                        )
                      }
                    ><IconX size={14} /></button>
                  </HoverHint>
                )}
              </span>
            </div>
          )
        })}
        {open && (
          <div className="git-new-branch-form git-worktree-form">
            <input
              type="text"
              className="git-new-branch-input"
              aria-label={t('worktree.namePlaceholder')}
              placeholder={t('worktree.namePlaceholder')}
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                if (!branchDirty) setBranch(`worktree-${e.target.value.trim() || 'name'}`)
              }}
              autoFocus
            />
            <input
              type="text"
              className="git-new-branch-input"
              aria-label={t('worktree.branchPlaceholder')}
              placeholder={t('worktree.branchPlaceholder')}
              value={targetBranch}
              onChange={(e) => { setBranchDirty(true); setBranch(e.target.value) }}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={!name.trim() || writeOps.busyOps.size > 0}
              onClick={() => void run(t('worktree.create'), async () => {
                await writeOps.worktreeCreate({
                  path: joinPath(parentOf(baseDir), `${baseNameOf(baseDir)}-${name.trim()}`),
                  branch: targetBranch.trim() || `worktree-${name.trim()}`,
                  baseRef: status.branch ?? 'HEAD',
                  newBranch: true,
                })
                setName('')
                setBranch('')
                setBranchDirty(false)
                setOpen(false)
              })}
            >{t('worktree.create')}</button>
            <div className="git-panel-section-empty">
              {targetPath
                ? t('worktree.target', { path: targetPath, baseRef: status.branch ?? 'HEAD' })
                : t('worktree.createHint')}
            </div>
          </div>
        )}
      </div>
    </AnimatedDetails>
  )
}

// ── Recent commits ────────────────────────────────────────────────────

interface CommitListProps {
  sessionId: string
  cwd: string | undefined
  /** Hash of the one commit whose accordion is open, or null. */
  expandedCommit: string | null
  onToggleCommit: (hash: string) => void
  /** GitPanel-owned hash → commit-detail cache (survives collapse). */
  commitFileCache: Map<string, GitCommitResponse>
  /** Path of the keyboard-selected commit file row, or null. */
  selectedPath: string | null
  onSelectFile: (path: string) => void
}

function CommitList({
  sessionId,
  cwd,
  expandedCommit,
  onToggleCommit,
  commitFileCache,
  selectedPath,
  onSelectFile,
}: CommitListProps) {
  const t = useT('git')
  const { data: commits, loading, error } = useGitLog(cwd, sessionId, 30, true)
  if (loading) return <div className="git-commits-empty">{t('empty.loadingCommits')}</div>
  if (error) return <div className="git-commits-empty git-commits-error">{error}</div>
  // Without a cwd nothing can have loaded, so the same empty state covers it.
  if (!cwd || !commits || commits.length === 0) return <div className="git-commits-empty">{t('empty.noCommits')}</div>
  return (
    <ul className="git-commits-list">
      {commits.map((c) => (
        <CommitRow
          key={c.hash}
          sessionId={sessionId}
          cwd={cwd}
          hash={c.hash}
          subject={c.subject}
          author={c.author}
          date={c.date}
          body={commitFileCache.get(c.hash)?.commit.body ?? ''}
          expanded={expandedCommit === c.hash}
          onToggle={() => onToggleCommit(c.hash)}
          cache={commitFileCache}
          selectedPath={expandedCommit === c.hash ? selectedPath : null}
          onSelectFile={onSelectFile}
        />
      ))}
    </ul>
  )
}
