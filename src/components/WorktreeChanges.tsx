// Per-session Worktree-changes overlay — "what did the isolated worktree
// do". Three tabs, all scoped to the worktree's own git state via
// cwd = the worktree path (a sibling working directory of the same repo):
//
//   - Uncommitted  — staged/unstaged/untracked in the worktree (via the
//                    shared status + per-file diff surface, cwd-targeted).
//   - Branch       — the worktree branch's own commits since it forked off
//                    baseRef (`baseRef...branch`, three-dot).
//   - vs base      — the head-to-head diff baseRef..branch (two-dot), which
//                    also reflects baseRef changes the branch doesn't have.
//
// Renders as an in-column overlay (same `git` variant as the GitPanel),
// only mounted while open — no lazy chunk needed. Reuses the git-panel
// CSS classes so the rows / diffs read identically to the main Git panel.

import { cx } from '../utils/cx'
import { useCallback, useId, useRef, useState } from 'react'
import { Overlay } from './Overlay'
import {
  fileResource,
  diffResource,
  type DiffBasis,
} from '../../shared/resource-address'
import { resolveAbsolutePath } from '../utils/paths'
import { useOpenResource } from '../resources/context'
import { FullDiffViewer } from './FullDiffViewer'
import { HoverHint } from './HoverHint'
import { DiffView } from './DiffView'
import { AnimatedCollapse } from './AnimatedCollapse'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import {
  useGitStatus,
  useGitDiff,
  useGitRangeDiff,
  useGitRangeDiffFile,
  gitDiffQuery,
  gitRangeDiffFileQuery,
} from '../hooks/useGitStatus'
import { api } from '../hooks/useApi'
import {
  IconX,
  IconRefresh,
  IconLoader,
  IconGitFork,
  IconSearch,
  IconChevronDown,
  IconChevronRight,
} from './icons/ToolIcons'
import type { GitDiff, GitRangeFile, GitStatus } from '../../shared/git-types'
import type { GitKey } from '../../shared/i18n/dictionaries/en/git'
import { useT, type TFunction } from '../i18n/useT'
import { useSlidingLens } from '../hooks/useSlidingLens'

type Tab = 'uncommitted' | 'branch' | 'base'

type RangeRow = GitRangeFile

interface Props {
  sessionId: string
  /** Worktree directory (its own working tree). Null while the EnterWorktree
   *  intent is a claimed-but-unconfirmed worktree (no matching git path). */
  cwd: string | null
  /** The worktree's checked-out head branch, e.g. `worktree-feature-auth`. */
  branchName: string | null
  /** The session's own branch (the diff base), e.g. `main`. */
  baseRef: string | null
  /** Human label for the header (the worktree name). */
  displayName: string
  onClose: () => void
  /** Render the bare panel (no Overlay) inside the side panel's Git page. */
  docked?: boolean
}

const TABS: Array<{ id: Tab; label: GitKey }> = [
  { id: 'uncommitted', label: 'worktree.uncommitted' },
  { id: 'branch', label: 'worktree.branch' },
  { id: 'base', label: 'worktree.vsBase' },
]

function diffTitle(files: RangeRow[] | undefined, t: TFunction<'git'>): string {
  if (!files || files.length === 0) return t('worktree.noFileChanges')
  const additions = files.reduce((n, f) => n + f.insertions, 0)
  const deletions = files.reduce((n, f) => n + f.deletions, 0)
  return t.plural('worktree.summary', files.length, {
    additions,
    deletions,
    files: files.length,
  })
}

export function WorktreeChanges({ sessionId, cwd, branchName, baseRef, displayName, onClose, docked = false }: Props) {
  const t = useT('git')
  const [tab, setTab] = useState<Tab>('uncommitted')
  const [expanded, setExpanded] = useState<string | null>(null)
  const openResource = useOpenResource()
  // The resource preview is a portal modal stacked above this overlay, so the
  // worktree panel stays mounted behind it (no state reset on return).
  const handleOpenFile = useCallback(
    (path: string) => {
      if (!cwd) return
      openResource(sessionId, fileResource(sessionId, resolveAbsolutePath(cwd, path)))
    },
    [cwd, sessionId, openResource],
  )

  // Open a row's diff as a resource. The basis follows the active tab: the
  // uncommitted tab is worktree/staged, the branch/base tabs are ref ranges.
  const handleOpenDiff = useCallback(
    (path: string, staged: boolean) => {
      if (!cwd) return
      let basis: DiffBasis
      if (tab === 'uncommitted') {
        basis = staged ? { type: 'staged' } : { type: 'worktree' }
      } else {
        if (!baseRef || !branchName) return
        basis = { type: 'range', from: baseRef, to: branchName, mergeBase: tab === 'branch' }
      }
      openResource(sessionId, diffResource({ sessionId, cwd, path, basis }))
    },
    [tab, cwd, baseRef, branchName, sessionId, openResource],
  )
  const tablistRef = useRef<HTMLDivElement>(null)
  const { lensRef: tabLensRef, ready: tabLensReady } = useSlidingLens(tablistRef, '.git-tab.active', 2, 2)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollContentRef = useRef<HTMLDivElement>(null)
  // Unique-per-instance tab ids: up to 3 panels can hold this overlay open at
  // once, and duplicate DOM ids would make aria-controls/aria-labelledby
  // resolve to the first instance (review finding).
  const tabIdBase = useId()
  const tabpanelId = `${tabIdBase}-tabpanel`
  const tabIdOf = (id: Tab) => `${tabIdBase}-tab-${id}`

  // Roving-tabindex arrow navigation (selection follows focus).
  const handleTablistKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const idx = TABS.findIndex((t) => t.id === tab)
    const next = e.key === 'ArrowRight'
      ? (idx + 1) % TABS.length
      : (idx - 1 + TABS.length) % TABS.length
    const nextId = TABS[next].id
    setTab(nextId)
    requestAnimationFrame(() => {
      tablistRef.current
        ?.querySelector<HTMLElement>(`#${CSS.escape(tabIdOf(nextId))}`)
        ?.focus()
    })
  }

  // Uncommitted tab uses the shared status surface pointed at the worktree path.
  const status = useGitStatus(cwd ?? undefined, sessionId, { enabled: !!cwd && tab === 'uncommitted' })
  // Branch tabs use the range diff. `...` (mergeBase) for the branch's own
  // work; `..` (tip) for the head-to-head diff vs base.
  const branchRange = useGitRangeDiff(cwd ?? undefined, sessionId, baseRef ?? undefined, branchName ?? undefined, true, !!cwd && tab === 'branch')
  const baseRange = useGitRangeDiff(cwd ?? undefined, sessionId, baseRef ?? undefined, branchName ?? undefined, false, !!cwd && tab === 'base')

  const uncommitted = status.data?.isRepo === true ? status.data : null
  const uncommittedFiles = uncommitted ? [...uncommitted.staged, ...uncommitted.unstaged, ...uncommitted.untracked] : []

  const rangeFiles: RangeRow[] =
    tab === 'branch' ? (branchRange.data?.files ?? [])
    : tab === 'base' ? (baseRange.data?.files ?? [])
    : []

  const loading = tab === 'uncommitted' ? status.loading : tab === 'branch' ? branchRange.loading : baseRange.loading
  const error = tab === 'uncommitted' ? status.error : tab === 'branch' ? branchRange.error : baseRange.error
  const refresh = () => {
    status.refresh(); branchRange.refresh(); baseRange.refresh()
  }

  // The tab body grows/shrinks as file lists load and tabs switch; tween its
  // height instead of jumping. The measure caps at the card ceiling (pin-
  // independent). `.git-panel-scroll-content` is the content-sized wrapper the
  // observer watches; the key also drives the tween without ResizeObserver.
  // A row's diff fold (AnimatedCollapse in RowShell) owns its own height motion
  // — the hook stands down for it and follows natively.
  const measureScrollHeight = useCallback(() => {
    const box = scrollRef.current
    const content = scrollContentRef.current
    const card = box?.closest('.git-panel') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [])
  useAutoHeightTransition(scrollRef, `${tab}|${loading}|${error ?? ''}|${uncommittedFiles.length}|${rangeFiles.length}`, {
    measureTargetHeight: measureScrollHeight,
    observe: scrollContentRef,
  })

  const panel = (
      <div className={cx('git-panel', docked ? 'git-panel-docked' : '')} role="region" aria-label={t('worktree.title')}>
        <header className="git-panel-header">
          <span className="git-panel-branch">
            <IconGitFork size={14} />
            {cwd ? branchName ?? displayName : `${displayName} ${t('worktree.unconfirmed')}`}
          </span>
          <div
            className="git-panel-tabs"
            role="tablist"
            aria-label={t('worktree.scope')}
            ref={tablistRef}
            onKeyDown={handleTablistKeyDown}
          >
            <span
              className="git-tabs-lens"
              ref={tabLensRef}
              data-ready={tabLensReady ? 'true' : undefined}
              aria-hidden="true"
            />
            {TABS.map((entry) => (
              <button
                key={entry.id}
                role="tab"
                id={tabIdOf(entry.id)}
                aria-selected={tab === entry.id}
                aria-controls={tabpanelId}
                tabIndex={tab === entry.id ? 0 : -1}
                className={cx('git-tab', tab === entry.id ? 'active' : '')}
                onClick={() => setTab(entry.id)}
              >
                {t(entry.label)}
              </button>
            ))}
          </div>
          <span className="git-panel-spacer" />
          <HoverHint label={diffTitle(tab === 'uncommitted' ? (uncommittedFiles as RangeRow[]) : rangeFiles, t)} side="bottom">
            <span className="git-panel-total-changes">
              {tab === 'uncommitted' && uncommittedFiles.length > 0 && (
                <>
                  <span className="git-file-additions">+{uncommittedFiles.reduce((n, f) => n + (f.insertions ?? 0), 0)}</span>
                  <span className="git-file-deletions">−{uncommittedFiles.reduce((n, f) => n + (f.deletions ?? 0), 0)}</span>
                </>
              )}
              {tab !== 'uncommitted' && rangeFiles.length > 0 && (
                <>
                  <span className="git-file-additions">+{rangeFiles.reduce((n, f) => n + f.insertions, 0)}</span>
                  <span className="git-file-deletions">−{rangeFiles.reduce((n, f) => n + f.deletions, 0)}</span>
                </>
              )}
            </span>
          </HoverHint>
          <HoverHint label={loading ? t('action.refreshing') : t('action.refresh')} side="bottom">
            <button className="git-panel-icon-btn" onClick={refresh} disabled={loading} aria-label={t('action.refresh')}>
              {loading ? <IconLoader size={14} className="git-panel-spin" /> : <IconRefresh size={14} />}
            </button>
          </HoverHint>
          <HoverHint label={t('action.close')} side="bottom">
            <button className="git-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
          </HoverHint>
        </header>

        {/* Single tabpanel container: the active tab's content renders
            conditionally inside, so the labelled-by points at the active
            tab and tabIndex lets keyboard users reach the pane. */}
        <div
          className="git-panel-scroll"
          role="tabpanel"
          id={tabpanelId}
          aria-labelledby={tabIdOf(tab)}
          tabIndex={0}
          ref={scrollRef}
        >
          <div className="git-panel-scroll-content" ref={scrollContentRef}>
          {!cwd || !branchName ? (
            <div className="git-panel-empty">{t('worktree.noConfirmed')}</div>
          ) : error ? (
            <div className="git-panel-error">{error}</div>
          ) : loading ? (
            <div className="git-panel-empty">{t('state.loading')}</div>
          ) : tab === 'uncommitted' ? (
            uncommittedFiles.length === 0 ? (
              <div className="git-panel-empty">{t('worktree.noUncommitted')}</div>
            ) : (
              <UncommittedList
                sessionId={sessionId}
                cwd={cwd}
                status={uncommitted}
                expanded={expanded}
                onExpanded={setExpanded}
                onOpen={handleOpenFile}
                onOpenDiff={handleOpenDiff}
              />
            )
          ) : rangeFiles.length === 0 ? (
            <div className="git-panel-empty">{t('worktree.noRangeChanges')}</div>
          ) : (
            <RangeList
              sessionId={sessionId}
              cwd={cwd}
              baseRef={baseRef!}
              branchName={branchName}
              mergeBase={tab === 'branch'}
              files={rangeFiles}
              expanded={expanded}
              onExpanded={setExpanded}
              onOpen={handleOpenFile}
              onOpenDiff={handleOpenDiff}
            />
          )}
          </div>
        </div>

        </div>
  )

  // Docked: the Git page's Worktree segment hosts the bare panel.
  if (docked) return panel

  return (
    <Overlay variant="git" ariaLabel={t('worktree.title')} open onClose={onClose} renderCard={false} trapRefTarget="backdrop" focusEscapeSelector=".chat-panel">
      {panel}
    </Overlay>
  )
}

// ── Uncommitted list ──────────────────────────────────────────────────

function UncommittedList(props: {
  sessionId: string
  cwd: string
  status: GitStatus | null
  expanded: string | null
  onExpanded: (k: string | null) => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  const { sessionId, cwd, status, expanded, onExpanded, onOpen, onOpenDiff } = props
  if (!status) return null
  const staged = status.staged.map((f) => ({ ...f, staged: true } as const))
  const unstaged = status.unstaged.map((f) => ({ ...f, staged: false } as const))
  const untracked = status.untracked.map((f) => ({ ...f, staged: false } as const))
  const rows = [...staged, ...unstaged, ...untracked]

  return (
    <FileRowGroup
      sessionId={sessionId}
      cwd={cwd}
      rows={rows}
      mergeBase={false}
      expanded={expanded}
      onExpanded={onExpanded}
      onOpen={onOpen}
      onOpenDiff={onOpenDiff}
    />
  )
}

// ── Range list ────────────────────────────────────────────────────────

function RangeList(props: {
  sessionId: string
  cwd: string
  baseRef: string
  branchName: string
  mergeBase: boolean
  files: RangeRow[]
  expanded: string | null
  onExpanded: (k: string | null) => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  const { sessionId, cwd, files, expanded, onExpanded, onOpen, onOpenDiff } = props
  const rows = files.map((f) => ({ path: f.path, status: f.status as string, insertions: f.insertions, deletions: f.deletions, staged: false as const }))
  return <FileRowGroup sessionId={sessionId} cwd={cwd} rows={rows} mergeBase={props.mergeBase} rangeProps={props} expanded={expanded} onExpanded={onExpanded} onOpen={onOpen} onOpenDiff={onOpenDiff} />
}

interface RowLike {
  path: string
  status: string
  insertions?: number
  deletions?: number
  staged: boolean
}

/** Shared file-list + expandable-diff renderer for both the uncommitted
 *  (staged/unstaged) and range (branch/base) tabs. The diff body is
 *  fetched lazily per row on expand via the appropriate endpoint. */
function FileRowGroup(props: {
  sessionId: string
  cwd: string
  rows: RowLike[]
  mergeBase: boolean
  rangeProps?: { baseRef: string; branchName: string }
  expanded: string | null
  onExpanded: (k: string | null) => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  const { sessionId, cwd, rows, mergeBase, rangeProps, expanded, onExpanded, onOpen, onOpenDiff } = props

  return (
    <>
      {rows.map((row) => (
        <FileRow
          key={`${row.path}:${row.staged}`}
          sessionId={sessionId}
          cwd={cwd}
          row={row}
          mergeBase={mergeBase}
          rangeProps={rangeProps}
          open={expanded === `${row.path}:${row.staged}`}
          onToggle={() => onExpanded(expanded === `${row.path}:${row.staged}` ? null : `${row.path}:${row.staged}`)}
          onOpen={onOpen}
          onOpenDiff={onOpenDiff}
        />
      ))}
    </>
  )
}

/** One file row with an expandable diff body. Dispatch to the uncommitted
 *  (staged/unstaged) vs range (branch/base) variants — each is a separate
 *  component so it can call its own diff hook unconditionally. */
function FileRow(props: {
  sessionId: string
  cwd: string
  row: RowLike
  mergeBase: boolean
  rangeProps?: { baseRef: string; branchName: string }
  open: boolean
  onToggle: () => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  if (props.rangeProps) {
    return <RangeFileRow {...props} rangeProps={props.rangeProps} />
  }
  return <UncommittedFileRow {...props} />
}

function RowShell(props: {
  row: RowLike
  open: boolean
  onToggle: () => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
  diff: { loading: boolean; error: string | null; data: GitDiff | null }
  /** Loads the complete diff body for the FullDiffViewer escape hatch. */
  fetchFullText: (signal?: AbortSignal) => Promise<string>
}) {
  const { row, open, onToggle, onOpen, onOpenDiff, diff, fetchFullText } = props
  const t = useT('git')
  const path = row.path
  // Escape hatch state lives here so both row kinds share one viewer.
  const [showFull, setShowFull] = useState(false)
  const openFull = useCallback(() => setShowFull(true), [])
  const isUntracked = row.status[0] === '?'
  const hasCounts = row.insertions != null || row.deletions != null
  // Tracked rows are an accordion: a `.git-file-row-line` holding the toggle
  // (status / path / +− counts / chevron) + actions, then the diff body below
  // when open. This mirrors GitPanel's `.git-file-row` DOM contract — the CSS
  // column-flexes `.git-file-row` and expects the header row to be a single
  // full-width toggle, NOT bare sibling spans (which stack vertically).
  if (isUntracked) {
    // Untracked files have no diff to expand (GitPanel treats them the same
    // way): a static inline row with only the open-file action.
    return (
      <div className="git-file-row untracked">
        <div className="git-file-row-line">
          <span className="git-file-row-toggle untracked-static" title={path}>
            <span className="git-file-status status-?">?</span>
            <span className="git-file-path">{path}</span>
          </span>
          <div className="git-file-actions">
            <button
              type="button"
              className="git-action-btn"
              onClick={() => onOpen(path)}
              aria-label={t('worktree.openAria', { path })}
              title={t('worktree.openFile')}
            >
              <IconSearch size={13} />
            </button>
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className={open ? 'git-file-row open' : 'git-file-row'}>
      <div className="git-file-row-line">
        <button
          type="button"
          className="git-file-row-toggle"
          onClick={onToggle}
          aria-expanded={open}
          aria-label={t('worktree.toggleDiff', { path })}
          title={path}
        >
          <span className={`git-file-status status-${row.status[0]}`}>{row.status[0]}</span>
          <span className="git-file-path">{path}</span>
          {hasCounts && (
            <span className="git-file-changes">
              {row.insertions != null && row.insertions > 0 && (
                <span className="git-file-additions">+{row.insertions}</span>
              )}
              {row.deletions != null && row.deletions > 0 && (
                <span className="git-file-deletions">−{row.deletions}</span>
              )}
            </span>
          )}
          <span className="git-file-arrow" aria-hidden>
            {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </span>
        </button>
        {row.status[0] !== 'D' && row.status[0] !== 'R' && (
          <div className="git-file-actions">
            <button
              type="button"
              className="git-action-btn"
              onClick={() => onOpen(path)}
              aria-label={t('worktree.openAria', { path })}
              title={t('worktree.openFile')}
            >
              <IconSearch size={13} />
            </button>
          </div>
        )}
      </div>
      <AnimatedCollapse open={open} animateResize className="git-file-diff-collapse">
        {open && (
          <div className="git-file-diff-wrap">
            <div className="git-file-diff-header">
              <button
                type="button"
                className="git-diff-open-preview"
                aria-label={t('row.openDiffPreviewFor', { path })}
                onClick={() => onOpenDiff(path, row.staged)}
              >
                {t('row.openDiffPreview')}
              </button>
            </div>
            {diff.loading && <div className="git-file-diff-loading">{t('state.loading')}</div>}
            {diff.error && <div className="git-file-diff-error">{diff.error}</div>}
            {diff.data && diff.data.isBinary && <div className="git-file-diff-binary">{t('worktree.binary')}</div>}
            {diff.data && !diff.data.isBinary && (
              <DiffView
                text={diff.data.text}
                truncated={diff.data.truncated}
                totalLines={diff.data.totalLines}
                onShowFull={openFull}
              />
            )}
          </div>
        )}
      </AnimatedCollapse>
      <FullDiffViewer
        open={showFull}
        onClose={() => setShowFull(false)}
        name={path}
        fetchText={fetchFullText}
      />
    </div>
  )
}

function UncommittedFileRow(props: {
  sessionId: string
  cwd: string
  row: RowLike
  open: boolean
  onToggle: () => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  const { sessionId, cwd, row, open, onToggle, onOpen, onOpenDiff } = props
  const { data, loading, error } = useGitDiff(cwd, sessionId, open ? row.path : undefined, row.staged, open)
  const fetchFullText = useCallback(
    (signal?: AbortSignal): Promise<string> =>
      api.get<GitDiff>(gitDiffQuery(sessionId, row.path, row.staged, { full: true }), { signal }).then((d) => d.text),
    [sessionId, row.path, row.staged],
  )
  return (
    <RowShell
      row={row}
      open={open}
      onToggle={onToggle}
      onOpen={onOpen}
      onOpenDiff={onOpenDiff}
      diff={{ loading, error, data }}
      fetchFullText={fetchFullText}
    />
  )
}

function RangeFileRow(props: {
  sessionId: string
  cwd: string
  row: RowLike
  mergeBase: boolean
  rangeProps: { baseRef: string; branchName: string }
  open: boolean
  onToggle: () => void
  onOpen: (path: string) => void
  onOpenDiff: (path: string, staged: boolean) => void
}) {
  const { sessionId, cwd, row, mergeBase, rangeProps, open, onToggle, onOpen, onOpenDiff } = props
  const { data, loading, error } = useGitRangeDiffFile(
    cwd,
    sessionId,
    rangeProps.baseRef,
    rangeProps.branchName,
    mergeBase,
    open ? row.path : undefined,
    open,
  )
  const fetchFullText = useCallback(
    (signal?: AbortSignal): Promise<string> =>
      api
        .get<GitDiff>(
          gitRangeDiffFileQuery(cwd, rangeProps.baseRef, rangeProps.branchName, mergeBase, row.path, {
            full: true,
          }),
          { signal },
        )
        .then((d) => d.text),
    [cwd, rangeProps.baseRef, rangeProps.branchName, mergeBase, row.path],
  )
  return (
    <RowShell
      row={row}
      open={open}
      onToggle={onToggle}
      onOpen={onOpen}
      onOpenDiff={onOpenDiff}
      diff={{ loading, error, data }}
      fetchFullText={fetchFullText}
    />
  )
}
