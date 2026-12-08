// Side-panel Files page: a lazy file tree of the shown session's cwd plus the
// composer's file search. Directories load one level at a time from
// GET /sessions/:id/fs/list; a file click opens its preview tab. Works for
// dormant sessions (the listing needs only the cwd). Expanded folders refetch
// when a `git-snapshot` frame says the work tree changed.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionInfo } from '../types'
import type { WorkspaceListEntry, WorkspaceListResult } from '../../shared/workspace-list'
import { fileResource } from '../../shared/resource-address'
import { api } from '../hooks/useApi'
import { useOptionalWsHub } from '../hooks/useWsHub'
import { useFileSearch } from '../hooks/useFileSearch'
import { useOptionalOpenResource } from '../resources/context'
import { FileGlyph } from '../components/FileGlyph'
import { IconChevronDown, IconChevronRight, IconRefresh } from '../components/icons/ToolIcons'
import { formatError } from '../utils/format-error'
import { useT } from '../i18n/useT'

type DirState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; entries: WorkspaceListEntry[]; truncated: boolean }

function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

function joinAbs(root: string, rel: string): string {
  const base = root.replace(/[\\/]+$/, '')
  return rel ? `${base}/${rel}` : base
}

export function FilesPage({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const sessionId = session.id
  const hub = useOptionalWsHub()
  const openResource = useOptionalOpenResource()
  const [dirs, setDirs] = useState<Map<string, DirState>>(() => new Map())
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [root, setRoot] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const search = useFileSearch(sessionId, query.trim(), query.trim() !== '')

  // A directory absent from `dirs` renders as loading; `inflight` dedupes
  // requests, and `generation` drops responses that belong to a tree that
  // was reset (session switch / refresh) while they were in flight.
  const inflight = useRef(new Set<string>())
  const generation = useRef(0)
  const load = useCallback(
    (dir: string) => {
      if (inflight.current.has(dir)) return
      inflight.current.add(dir)
      const gen = generation.current
      api
        .get<WorkspaceListResult>(`/sessions/${encodeURIComponent(sessionId)}/fs/list?path=${encodeURIComponent(dir)}`)
        .then((res) => {
          if (gen !== generation.current) return
          setRoot(res.root)
          setDirs((prev) => new Map(prev).set(dir, { status: 'ready', entries: res.entries, truncated: res.truncated }))
        })
        .catch((error: unknown) => {
          if (gen !== generation.current) return
          setDirs((prev) => new Map(prev).set(dir, { status: 'error', message: formatError(error) }))
        })
        .finally(() => {
          if (gen === generation.current) inflight.current.delete(dir)
        })
    },
    [sessionId],
  )

  const resetTree = useCallback((collapse: boolean) => {
    generation.current += 1
    inflight.current = new Set()
    setDirs(new Map())
    if (collapse) {
      setExpanded(new Set(['']))
      setRoot(null)
    }
  }, [])

  // A different session (or cwd) starts from a fresh, collapsed tree.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset on input change
    resetTree(true)
  }, [sessionId, session.cwd, resetTree])

  useEffect(() => {
    for (const dir of expanded) if (!dirs.has(dir)) load(dir)
  }, [expanded, dirs, load])

  // Work-tree changes (edits, commits, checkouts) re-read every open folder.
  const refreshAll = useCallback(() => resetTree(false), [resetTree])
  useEffect(() => {
    if (!hub) return
    const unsubscribe = hub.subscribe(sessionId)
    const off = hub.addSessionListener(sessionId, (frame) => {
      if (frame.kind === 'git-snapshot') refreshAll()
    })
    return () => {
      unsubscribe()
      off()
    }
  }, [hub, sessionId, refreshAll])

  const toggle = (dir: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(dir)) next.delete(dir)
      else next.add(dir)
      return next
    })

  const openFile = (rel: string) => {
    if (!openResource || !root) return
    openResource(sessionId, fileResource(sessionId, joinAbs(root, rel)))
  }

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const state = dirs.get(dir)
    if (!state || state.status === 'loading') {
      return <div className="side-tree-note" style={{ paddingLeft: 8 + depth * 14 }}>{t('state.loading')}</div>
    }
    if (state.status === 'error') {
      return <div className="side-tree-note side-tree-error" style={{ paddingLeft: 8 + depth * 14 }}>{state.message}</div>
    }
    if (state.entries.length === 0) {
      return <div className="side-tree-note" style={{ paddingLeft: 8 + depth * 14 }}>{t('sidePanel.emptyFolder')}</div>
    }
    return (
      <>
        {state.entries.map((entry) => {
          const rel = joinRel(dir, entry.name)
          const isDir = entry.type === 'dir'
          const open = isDir && expanded.has(rel)
          return (
            <div key={rel} role="none">
              <button
                type="button"
                role="treeitem"
                aria-expanded={isDir ? open : undefined}
                className={`side-tree-row${entry.ignored ? ' ignored' : ''}`}
                style={{ paddingLeft: 8 + depth * 14 }}
                title={rel}
                onClick={() => (isDir ? toggle(rel) : openFile(rel))}
              >
                <span className="side-tree-caret" aria-hidden>
                  {isDir ? (open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />) : null}
                </span>
                {!isDir && <FileGlyph path={entry.name} bare />}
                <span className="side-tree-name">{entry.name}</span>
              </button>
              {open && <div role="group">{renderDir(rel, depth + 1)}</div>}
            </div>
          )
        })}
        {state.truncated && (
          <div className="side-tree-note" style={{ paddingLeft: 8 + depth * 14 }}>{t('sidePanel.moreEntries')}</div>
        )}
      </>
    )
  }

  if (!session.cwd) {
    return <div className="side-page"><p className="side-card-empty">{t('sidePanel.noWorkingDir')}</p></div>
  }

  return (
    <div className="side-page side-page-files">
      <div className="side-files-bar">
        <input
          type="search"
          className="side-files-search"
          placeholder={t('sidePanel.searchFiles')}
          aria-label={t('sidePanel.searchFiles')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="btn btn-icon-sm" aria-label={t('sidePanel.refreshFiles')} title={t('sidePanel.refresh')} onClick={refreshAll}>
          <IconRefresh size={14} />
        </button>
      </div>
      {query.trim() !== '' ? (
        <div className="side-tree" role="listbox" aria-label={t('sidePanel.fileSearchResults')}>
          {search.results.length === 0 ? (
            <div className="side-tree-note">
              {search.loading ? t('sidePanel.searching') : t('sidePanel.noMatchingFiles')}
            </div>
          ) : (
            search.results.map((result) => (
              <button
                key={result.path}
                type="button"
                role="option"
                aria-selected={false}
                className="side-tree-row"
                disabled={result.dir}
                title={result.path}
                onClick={() => openFile(result.path.replace(/\/$/, ''))}
              >
                {!result.dir && <FileGlyph path={result.path} bare />}
                <span className="side-tree-name">{result.path}</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div className="side-tree" role="tree" aria-label={t('sidePanel.page.files')}>
          {renderDir('', 0)}
        </div>
      )}
    </div>
  )
}
