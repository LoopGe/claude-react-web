// GitPanel presentational sections (file rows, commit bar, branches, stashes,
// remotes, worktrees, commit list) extracted from GitPanel.tsx.

import { memo, useCallback, useState } from 'react'
import { useGitDiff, useGitLog, useGitBranches, useGitStashes, gitDiffQuery } from '../hooks/useGitStatus'
import { useGitWrite } from '../hooks/useGitWrite'
import { api } from '../hooks/useApi'
import { GitFileRow } from './GitFileRow'
import { CommitRow } from './GitCommitRows'
import { AnimatedDetails } from './AnimatedCollapse'
import { HoverHint } from './HoverHint'
import { IconX, IconSearch, IconChevronRight, IconRotateCcw, IconSparkles, IconCheck } from './icons/ToolIcons'
import { Skeleton } from './Skeleton'
import { useT } from '../i18n/useT'
import type {
  GitCommitResponse,
  GitDiff,
  GitFileEntry,
  GitStatus,
} from '../../shared/git-types'
import {
  STASH_REF,
  baseNameOf,
  joinPath,
  parentOf,
  type ChangeTotals,
  type ConfirmState,
} from './git-panel-helpers'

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

export function Section({ title, count, defaultOpen, children, actions, changeTotals }: SectionProps) {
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

export function EmptyHint({ children }: { children: React.ReactNode }) {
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

export const FileRow = memo(function FileRow({ file, sessionId, cwd, staged, selected, selectIndex, onSelect, writeOps, onError, askConfirm, onOpenFile, onOpenDiff }: FileRowProps) {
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
            ><IconSearch size={14} /></button>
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

export function UntrackedRow({ file, selected, selectIndex, onSelect, writeOps, onError, askConfirm, onOpenFile }: UntrackedRowProps) {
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
            ><IconSearch size={14} /></button>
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

export function CommitBar({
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
            {generateBusy ? '…' : <span className="u-inline-flex u-items-center u-gap-1"><IconSparkles size={12} /> {t('commit.generate')}</span>}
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

export function BranchesSection({ cwd, sessionId, currentBranch, writeOps, onError, askConfirm }: BranchesSectionProps) {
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

export function StashesSection({ cwd, sessionId, writeOps, onError, askConfirm }: StashesSectionProps) {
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

export function RemoteSection({ writeOps, onError, askConfirm }: RemoteSectionProps) {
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

export function WorktreesSection({ status, cwd, writeOps, onRefresh, onError, askConfirm }: WorktreesSectionProps) {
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

export function CommitList({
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

