// Modal directory picker.
//
// Browser has no real folder-chooser (File System Access API requires HTTPS
// and user gesture, and Electron-style dialogs aren't available), so we
// browse the server's filesystem instead. Click into sub-dirs, use ".." to
// go up, "Home" / "CWD" shortcuts, or edit the path inline and press Enter.

import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { HoverHint } from './HoverHint'
import { useMergedRef } from '../utils/mergedRef'
import { buildCrumbs } from '../utils/paths'
import { IconFolder, IconX } from './icons/ToolIcons'
import { AnimatedCollapse } from './AnimatedCollapse'
import { Overlay } from './Overlay'
import { useT } from '../i18n/useT'

interface DirEntry {
  name: string
  path: string
  isDir: boolean
}

interface ListResult {
  path: string
  parent: string | null
  entries: DirEntry[]
}

interface HomeResult {
  home: string
  cwd: string
  sep: string
}

interface Props {
  open?: boolean
  initialPath?: string
  title?: string
  selectLabel?: string
  footerHint?: string
  onPick: (path: string) => void
  onClose: () => void
}

export function DirectoryPicker({
  open = true,
  initialPath,
  title,
  selectLabel,
  footerHint,
  onPick,
  onClose,
}: Props) {
  const t = useT('files')
  const resolvedTitle = title ?? t('directory.title')
  const resolvedSelectLabel = selectLabel ?? t('directory.select')
  const resolvedFooterHint = footerHint ?? t('directory.hint')
  const [path, setPath] = useState<string>(initialPath ?? '')
  const [draft, setDraft] = useState<string>(initialPath ?? '')
  const [home, setHome] = useState<HomeResult | null>(null)
  const [list, setList] = useState<ListResult | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [showCreateRow, setShowCreateRow] = useState(false)
  const [createName, setCreateName] = useState('')
  const [creating, setCreating] = useState(false)
  const listBoxRef = useRef<HTMLDivElement>(null)
  const setListBoxOs = useOverlayScrollbar({ autoHide: 'leave' })
  const listBoxRefMerged = useMergedRef(listBoxRef, setListBoxOs)
  const listContentRef = useRef<HTMLDivElement>(null)

  const listAnimationKey = [
    loading ? 'loading' : 'ready',
    list?.path ?? '',
    list?.entries.length ?? 0,
  ].join('|')

  const measureListHeight = useCallback(() => {
    const listBox = listBoxRef.current
    const content = listContentRef.current
    if (!listBox || !content) return null
    const modal = listBox.closest('.modal') as HTMLElement | null
    const footer = modal?.querySelector('.modal-footer') as HTMLElement | null
    const availableModalHeight = modal?.parentElement?.clientHeight
      ? modal.parentElement.clientHeight * 0.84
      : Number.POSITIVE_INFINITY
    const availableListHeight = Math.max(0, availableModalHeight - listBox.offsetTop - (footer?.offsetHeight ?? 0))
    const listStyle = window.getComputedStyle(listBox)
    const verticalPadding = parseFloat(listStyle.paddingTop) + parseFloat(listStyle.paddingBottom)
    const contentHeight = content.scrollHeight + verticalPadding
    // A squeezed geometry is a real 0 ceiling — no falsy-zero fail-open to
    // the full content height (same rule as settings-panel-measure).
    return Math.min(contentHeight, availableListHeight)
  }, [])

  const { captureHeight: captureListHeight } = useAutoHeightTransition(listBoxRef, listAnimationKey, {
    measureTargetHeight: measureListHeight,
    observe: listContentRef,
  })

  const loadList = useCallback(async (p: string, hidden: boolean) => {
    captureListHeight()
    setLoading(true)
    setError(null)
    try {
      const res = await api.get<ListResult>(`/fs/list?path=${encodeURIComponent(p)}&hidden=${hidden ? 1 : 0}`)
      setList(res)
      setPath(res.path)
      setDraft(res.path)
      setShowCreateRow(false)
      setCreateName('')
      listBoxRef.current?.scrollTo({ top: 0 })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [captureListHeight])

  // Bootstrap: load home + initial listing
  useEffect(() => {
    ;(async () => {
      try {
        const h = await api.get<HomeResult>('/fs/home')
        setHome(h)
        await loadList(initialPath || h.cwd, false)
      } catch (e) {
        setError((e as Error).message)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const gotoDraft = () => {
    if (!draft.trim()) return
    void loadList(draft.trim(), showHidden)
  }

  const createFolder = useCallback(async () => {
    const name = createName.trim()
    if (!name || !list || creating) return
    setCreating(true)
    setError(null)
    try {
      const res = await api.post<{ path: string }>('/fs/mkdir', { parent: list.path, name })
      setCreateName('')
      setShowCreateRow(false)
      // Enter the new directory (spec §1: post-create behavior = enter).
      await loadList(res.path, showHidden)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setCreating(false)
    }
  }, [createName, list, creating, showHidden, loadList])

  // Windows: the server's virtual drives view (`/`) — there is no real
  // directory to create folders in, and `/` is not a pickable cwd.
  const isWindows = home?.sep === '\\'
  const atDrivesView = isWindows && path === '/'
  const pickTarget = draft.trim() || path

  const crumbs = buildCrumbs(path).map((c) =>
    isWindows && c.path === '/' ? { ...c, label: t('directory.computer') } : c,
  )

  return (
    <Overlay
      variant="modal"
      ariaLabel={resolvedTitle}
      open={open}
      onClose={onClose}
      // The create row is the topmost layer: one Escape dismisses it before
      // falling through to close the whole picker.
      escapeBehavior="custom"
      onEscape={() => {
        if (showCreateRow) {
          setShowCreateRow(false)
          setCreateName('')
          return
        }
        onClose()
      }}
      inertOnExit
    >
        <div className="modal-header">
          <h3>{resolvedTitle}</h3>
          <button className="btn" onClick={onClose} style={{ padding: '2px 10px' }} aria-label={t('action.close')}>
            <IconX size={14} />
          </button>
        </div>

        <div className="modal-toolbar">
          <HoverHint label={t('directory.homeHint')} side="top">
            <button
              className="btn"
              onClick={() => home && void loadList(home.home, showHidden)}
              disabled={!home || creating}
            >
              {t('directory.home')}
            </button>
          </HoverHint>
          <HoverHint label={t('directory.cwdHint')} side="top">
            <button
              className="btn"
              onClick={() => home && void loadList(home.cwd, showHidden)}
              disabled={!home || creating}
            >
              {t('directory.cwd')}
            </button>
          </HoverHint>
          <button
            className="btn"
            onClick={() => list?.parent && void loadList(list.parent, showHidden)}
            disabled={!list?.parent || creating}
          >
            ↑ {t('directory.up')}
          </button>
          <label className="toggle">
            <input type="checkbox" checked={showHidden} onChange={(e) => {
              setShowHidden(e.target.checked)
              void loadList(path, e.target.checked)
            }} />
            {t('directory.hidden')}
          </label>
          <HoverHint label={t('directory.newFolderHint')} side="top">
            <button
              className="btn"
              onClick={() => { setShowCreateRow(true); setCreateName('') }}
              disabled={loading || !list || creating || atDrivesView}
            >
              + {t('directory.newFolder')}
            </button>
          </HoverHint>
        </div>

        <div className="modal-path">
          <input
            className="input"
            value={draft}
            disabled={creating}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                gotoDraft()
              }
            }}
            aria-label={t('directory.pathAria')}
            placeholder="/absolute/path"
            spellCheck={false}
          />
          <button className="btn" onClick={gotoDraft} disabled={loading || creating}>
            {t('directory.go')}
          </button>
        </div>

        <div className="modal-crumbs">
          {crumbs.map((c, i) => (
            <span key={c.path}>
              <button className="crumb" onClick={() => void loadList(c.path, showHidden)} disabled={creating}>
                {c.label}
              </button>
              {i < crumbs.length - 1 && <span className="crumb-sep">/</span>}
            </span>
          ))}
        </div>

        <AnimatedCollapse open={!!error} className="modal-error-collapse">
          {error && <div className="modal-error">{error}</div>}
        </AnimatedCollapse>

        <div className="modal-list" ref={listBoxRefMerged}>
          {showCreateRow && (
            <div className="modal-create-row">
              <span className="folder-icon"><IconFolder size={14} /></span>
              <input
                className="input modal-create-input"
                autoFocus
                aria-label={t('directory.newFolderNameAria')}
                placeholder={t('directory.newFolderNamePlaceholder')}
                value={createName}
                disabled={creating}
                onChange={(e) => setCreateName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void createFolder()
                  }
                }}
                spellCheck={false}
              />
              <button
                className="btn"
                onClick={() => void createFolder()}
                disabled={creating || !createName.trim()}
              >
                {creating ? t('directory.creating') : t('action.create')}
              </button>
              <button
                className="btn btn-icon-sm"
                onClick={() => { setShowCreateRow(false); setCreateName('') }}
                disabled={creating}
                aria-label={t('directory.cancelCreateAria')}
              >
                <IconX size={12} />
              </button>
            </div>
          )}
          <div className="modal-list-content" ref={listContentRef}>
            {loading ? (
              <div className="modal-empty">{t('directory.loading')}</div>
            ) : list && list.entries.length > 0 ? (
              list.entries.map((e) => (
                <button
                  key={e.path}
                  className="modal-list-item"
                  onDoubleClick={() => !creating && void loadList(e.path, showHidden)}
                  onClick={() => setDraft(e.path)}
                  disabled={creating}
                >
                  <span className="folder-icon"><IconFolder size={14} /></span>
                  <span className="folder-name">{e.name}</span>
                </button>
              ))
            ) : (
              <div className="modal-empty">
                {list ? t('directory.empty') : t('directory.loading')}
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <span className="hint">{resolvedFooterHint}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={onClose}>
              {t('action.cancel')}
            </button>
            <button
              className="btn btn-primary"
              onClick={() => onPick(pickTarget)}
              disabled={!pickTarget || (isWindows && pickTarget === '/')}
            >
              {resolvedSelectLabel}
            </button>
          </div>
        </div>
    </Overlay>
  )
}
