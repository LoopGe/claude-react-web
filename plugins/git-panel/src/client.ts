// git-panel.claude-react-web — client-only Git workbench.
//
// The host hands this plugin a DOM container and a session-scoped context;
// every operation goes through the SAME canonical HTTP API as the core panel
// (`/api/sessions/:id/git/*`). There is deliberately no import of
// `server/git`, `git-tools`, or any React/app module: the plugin is
// self-contained, so disabling it (or disabling git-tools) cannot break the
// other surface.
//
// Host services are optional. When the host provides them, writes toast in the
// app's single toast surface and `git-snapshot` frames replace polling; a host
// that predates the services still works through the plugin's local toast and
// 5s poll fallback.

import { createGitTranslator } from './i18n'

interface PanelServices {
  notify?(level: 'info' | 'success' | 'error', message: string): void
  watchGitSnapshot?(listener: (frame: GitSnapshotFrame) => void): () => void
  /** Host-injected lookup for the active locale; absent → English fallback. */
  translate?(key: string, params?: Record<string, string | number>): string
  translatePlural?(base: string, count: number, params?: Record<string, string | number>): string
}

interface PanelContext {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  close: () => void
  services?: PanelServices
}

interface GitFileEntry {
  path: string
  status: string
  staged: boolean
  unstaged: boolean
  renamedFrom?: string
  insertions?: number
  deletions?: number
}

interface GitStatus {
  isRepo: true
  repoRoot: string
  branch: string | null
  detached: boolean
  ahead: number
  behind: number
  upstream: string | null
  state: string
  linkedWorktrees: Array<{ path: string; branch: string | null; locked: boolean; lockMessage: string | null }>
  staged: GitFileEntry[]
  unstaged: GitFileEntry[]
  untracked: GitFileEntry[]
}

interface GitBranch {
  name: string
  current: boolean
  upstream: string | null
}

interface GitStash {
  index: number
  ref: string
  message: string
  date: number
}

interface GitCommit {
  hash: string
  shortHash: string
  author: string
  date: number
  subject: string
}

interface GitCommitFile {
  path: string
  status: string
  insertions?: number
  deletions?: number
  renamedFrom?: string
}

interface GitCommitDetail {
  commit: GitCommit & { body?: string }
  files: GitCommitFile[]
}

interface GitDiff {
  path: string
  staged: boolean
  truncated: boolean
  totalLines: number
  text: string
  isBinary?: boolean
}

type StatusResponse = GitStatus | { isRepo: false }

/** The slice of a pushed `git-snapshot` frame this panel consumes. */
interface GitSnapshotFrame {
  kind: 'git-snapshot'
  cwd: string
  repoRoot: string
  status: StatusResponse
  branches: GitBranch[]
  stashes: GitStash[]
}

type SelectableKind = 'unstaged' | 'staged' | 'untracked' | 'commit-file'

type Selectable =
  | { kind: Exclude<SelectableKind, 'commit-file'>; file: GitFileEntry }
  | { kind: 'commit-file'; file: GitCommitFile; commitHash: string }

const STYLE_ID = 'git-panel-plugin-styles'

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.gitp-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg-panel,var(--bg));color:var(--fg);font:inherit;outline:none}
.gitp-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border);flex:0 0 auto}
.gitp-title{font-weight:600;font-size:13px;display:flex;align-items:center;gap:6px}
.gitp-branch{font-family:var(--mono,monospace);font-size:12px;padding:2px 6px;border:1px solid var(--border);border-radius:var(--radius-sm)}
.gitp-muted{color:var(--fg-muted);font-size:11px}
.gitp-spacer{flex:1}
.gitp-btn{border:1px solid var(--border);background:var(--bg-elevated,transparent);color:var(--fg);border-radius:var(--radius-sm);padding:4px 8px;font:inherit;font-size:12px;cursor:pointer}
.gitp-btn:hover:not(:disabled){background:var(--bg-hover)}
.gitp-btn:disabled{opacity:.45;cursor:default}
.gitp-btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg,#fff)}
.gitp-btn.danger{color:var(--danger-text,var(--danger))}
.gitp-body{flex:1;min-height:0;overflow:auto;padding:12px 14px 24px}
.gitp-sec{margin-bottom:16px}
.gitp-sec h3{margin:0 0 8px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:8px}
.gitp-count{color:var(--fg-muted);font-weight:400}
.gitp-row{display:flex;align-items:center;gap:8px;padding:5px 4px;border-bottom:1px solid var(--border-subtle,var(--border));font-size:12px}
.gitp-row:hover{background:var(--bg-hover)}
.gitp-row.selected{background:var(--bg-hover);box-shadow:inset 2px 0 0 var(--accent)}
.gitp-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono,monospace);cursor:pointer;text-align:left;background:none;border:0;color:inherit;padding:0}
.gitp-stat{font-family:var(--mono,monospace);font-size:11px;color:var(--fg-muted)}
.gitp-status{width:16px;text-align:center;font-family:var(--mono,monospace);font-weight:600}
.gitp-status.modified{color:var(--warn-text,var(--warn))}.gitp-status.added{color:var(--ok-text,var(--ok))}.gitp-status.deleted{color:var(--danger-text,var(--danger))}.gitp-status.untracked{color:var(--fg-muted)}
.gitp-diff{margin:4px 0 8px 18px;max-height:320px;overflow:auto;background:var(--bg-code,var(--bg-elev-2));border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px;white-space:pre;font-family:var(--mono,monospace);font-size:11px;line-height:1.45}
.gitp-empty{color:var(--fg-muted);font-size:12px;padding:6px 4px}
.gitp-banner{display:flex;align-items:center;gap:8px;padding:8px 10px;margin-bottom:10px;border:1px solid var(--warning,var(--warn));border-radius:var(--radius-sm);font-size:12px}
.gitp-textarea{width:100%;box-sizing:border-box;min-height:64px;resize:vertical;background:var(--bg-input,var(--bg-elev-2));color:var(--fg);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px;font:inherit;font-size:12px}
.gitp-input{background:var(--bg-input,var(--bg-elev-2));color:var(--fg);border:1px solid var(--border);border-radius:var(--radius-sm);padding:4px 8px;font:inherit;font-size:12px;min-width:0}
.gitp-inline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.gitp-sub{color:var(--fg-muted);font-size:11px;margin:2px 0 6px}
.gitp-hint{color:var(--fg-muted);font-size:11px;margin-left:auto}
.gitp-toast{position:fixed;right:18px;bottom:18px;z-index:10000;max-width:420px;padding:8px 12px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--bg-elev,#222);font-size:12px;box-shadow:0 6px 24px rgba(0,0,0,.35)}
.gitp-toast.error{border-color:var(--danger)}
`
  document.head.appendChild(style)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text != null) node.textContent = text
  return node
}

function button(label: string, onClick: () => void, className = 'gitp-btn'): HTMLButtonElement {
  const b = el('button', className, label)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

function statusLetter(entry: GitFileEntry | GitCommitFile): string {
  return entry.status || 'M'
}

function statusClass(entry: GitFileEntry | GitCommitFile): string {
  if (entry.status === 'A') return 'added'
  if (entry.status === 'D') return 'deleted'
  if (entry.status === '?' || entry.status === '!') return 'untracked'
  return 'modified'
}

/** Keyboard-selection identity — one row per (section, path). */
function selectionKey(row: Selectable): string {
  return `${row.kind}\u0000${row.file.path}`
}

function isWriteKeyInert(kind: SelectableKind): boolean {
  return kind === 'commit-file'
}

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

export default {
  activate(host: { registerPanel(id: string, mount: (container: HTMLElement, ctx: PanelContext) => () => void): () => void }) {
    return host.registerPanel('git', mount)
  },
}

function mount(container: HTMLElement, ctx: PanelContext): () => void {
  const t = createGitTranslator(ctx.services)
  injectStyles()
  let status: GitStatus | null = null
  let branches: GitBranch[] = []
  let stashes: GitStash[] = []
  let commits: GitCommit[] = []
  let loading = true
  let refreshing = false
  let busy = false
  let error: string | null = null
  let filter = ''
  let commitMessage = ''
  let newBranch = ''
  let autoStash = true
  let expandedPath: string | null = null
  let expandedStaged = false
  let diffText = ''
  let expandedCommit: string | null = null
  let commitFiles: GitCommitFile[] = []
  let commitDiffText = ''
  let commitDiffPath = ''
  let selectedIdx = 0
  let selectable: Selectable[] = []
  let worktreeFormOpen = false
  let worktreeName = ''
  let worktreeBranch = ''
  let worktreeBranchDirty = false
  let pendingScroll = false
  // Commit detail / per-file diff are keyed by immutable git objects, so the
  // cache survives collapse → re-expand (and a status push re-render) without
  // refetching.
  const commitCache = new Map<string, GitCommitDetail>()
  const commitDiffCache = new Map<string, string>()
  let disposed = false
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let stopSnapshots: (() => void) | undefined

  const root = el('div', 'git-panel gitp-root')
  root.tabIndex = -1
  const head = el('div', 'gitp-head')
  const title = el('div', 'gitp-title')
  title.append(el('span', '', 'Git'))
  const branchBadge = el('span', 'gitp-branch', '…')
  const sync = el('span', 'gitp-muted', '')
  const refreshBtn = button(t('action.refresh'), () => void refresh())
  const closeBtn = button(t('action.close'), () => ctx.close())
  head.append(title, branchBadge, sync, el('span', 'gitp-spacer'), refreshBtn, closeBtn)
  const body = el('div', 'gitp-body')
  root.append(head, body)

  const toast = el('div', 'gitp-toast')
  toast.style.display = 'none'
  root.append(toast)

  const base = `/api/sessions/${encodeURIComponent(ctx.sessionId)}/git`

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: init?.body ? { 'Content-Type': 'application/json', ...(init.headers ?? {}) } : init?.headers,
    })
    const payload = (await res.json().catch(() => ({}))) as { error?: string | { message?: string } }
    if (!res.ok) {
      const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message
      throw new Error(detail || t('error.requestFailed', { status: res.status }))
    }
    return payload as T
  }

  function showToast(message: string, isError = false): void {
    toast.textContent = message
    toast.className = `gitp-toast${isError ? ' error' : ''}`
    toast.style.display = 'block'
    window.setTimeout(() => {
      if (toast.textContent === message) toast.style.display = 'none'
    }, isError ? 6000 : 3000)
  }

  /** Route user-visible feedback through the host toast when available; the
   *  local toast is the standalone-host fallback (the panel is published to a
   *  separate marketplace, so it can run against an older host build). */
  function notify(level: 'info' | 'success' | 'error', message: string): void {
    if (ctx.services?.notify) {
      ctx.services.notify(level, message)
      return
    }
    showToast(message, level === 'error')
  }

  async function refresh(): Promise<void> {
    if (refreshing) return
    refreshing = true
    try {
      const [s, b, st, log] = await Promise.all([
        request<StatusResponse>('/status'),
        request<{ branches: GitBranch[] }>('/branches').catch(() => ({ branches: [] })),
        request<{ stashes: GitStash[] }>('/stashes').catch(() => ({ stashes: [] })),
        request<{ commits: GitCommit[] }>('/log?limit=20').catch(() => ({ commits: [] })),
      ])
      if (disposed) return
      status = s.isRepo ? s : null
      branches = b.branches
      stashes = st.stashes
      commits = log.commits
      error = null
    } catch (err) {
      if (disposed) return
      error = (err as Error).message
    } finally {
      refreshing = false
      loading = false
      render()
    }
  }

  /** Apply a pushed snapshot directly — zero refetch, mirroring the core
   *  panel's `useGitStatus` sink. A frame from a different work tree (a linked
   *  worktree shares the repo group) is dropped once this panel's repo is
   *  authoritative. */
  function applySnapshot(frame: GitSnapshotFrame): void {
    if (disposed) return
    const next = frame.status.isRepo ? frame.status : null
    if (status?.isRepo && next?.isRepo && status.repoRoot !== next.repoRoot) return
    status = next
    branches = frame.branches
    stashes = frame.stashes
    loading = false
    error = null
    render()
  }

  async function mutate(label: string, fn: () => Promise<unknown>): Promise<void> {
    if (busy) return
    busy = true
    error = null
    render()
    try {
      await fn()
      notify('success', label)
      await refresh()
    } catch (err) {
      error = (err as Error).message
      notify('error', error)
    } finally {
      busy = false
      render()
    }
  }

  async function loadDiff(entry: GitFileEntry, staged: boolean): Promise<void> {
    if (expandedPath === entry.path && expandedStaged === staged) {
      expandedPath = null
      render()
      return
    }
    expandedPath = entry.path
    expandedStaged = staged
    diffText = t('diff.loading')
    render()
    try {
      const diff = await request<GitDiff>(
        `/diff?path=${encodeURIComponent(entry.path)}&staged=${staged ? '1' : '0'}&full=1`,
      )
      if (disposed || expandedPath !== entry.path) return
      diffText = diff.isBinary ? t('diff.binary') : diff.text || t('diff.empty')
    } catch (err) {
      diffText = t('diff.loadFailed', { message: (err as Error).message })
    }
    render()
  }

  function filesSection(
    label: string,
    files: GitFileEntry[],
    staged: boolean,
    visible: GitFileEntry[],
    kind: Exclude<SelectableKind, 'commit-file'>,
    indexByKey: Map<string, number>,
  ): HTMLElement {
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', label), el('span', 'gitp-count', String(files.length)))
    if (files.length > 0) {
      const actions = el('span', 'gitp-inline')
      actions.append(
        button(staged ? t('action.unstageAll') : t('action.stageAll'), () =>
          void mutate(staged ? t('notify.unstagedAll') : t('notify.stagedAll'), () =>
            request(staged ? '/unstage' : '/stage', {
              method: 'POST',
              body: JSON.stringify({ paths: files.map((f) => f.path) }),
            }),
          ),
        ),
      )
      // Core-panel parity: only the unstaged section offers a destructive
      // bulk action (stage-all is enough for untracked files).
      if (kind === 'unstaged') {
        actions.append(
          button(
            t('action.discardAll'),
            () => {
              if (!window.confirm(t('confirm.discardAllPlugin', { count: files.length }))) return
              void mutate(t('notify.discardedAll'), () =>
                request('/discard', {
                  method: 'POST',
                  body: JSON.stringify({ paths: files.map((f) => f.path), confirm: true }),
                }),
              )
            },
            'gitp-btn danger',
          ),
        )
      }
      h.append(el('span', 'gitp-spacer'), actions)
    }
    sec.append(h)
    if (files.length === 0) {
      sec.append(el('div', 'gitp-empty', staged ? t('empty.nothingStaged') : t('empty.nothingHere')))
      return sec
    }
    if (visible.length === 0) {
      sec.append(el('div', 'gitp-empty', t('empty.noMatchesPeriod')))
      return sec
    }
    for (const entry of visible) {
      const rowIdx = indexByKey.get(selectionKey({ kind, file: entry }))
      const row = el('div', `gitp-row${rowIdx === selectedIdx ? ' selected' : ''}`)
      row.dataset.rowKind = kind
      row.dataset.rowPath = entry.path
      const statusEl = el('span', `gitp-status ${statusClass(entry)}`, statusLetter(entry))
      const pathBtn = button(entry.renamedFrom ? `${entry.renamedFrom} → ${entry.path}` : entry.path, () => {
        if (rowIdx != null) selectedIdx = rowIdx
        void loadDiff(entry, staged)
      }, 'gitp-path')
      pathBtn.title = t('action.showDiff')
      const stat = el('span', 'gitp-stat')
      if (entry.insertions || entry.deletions) stat.textContent = `+${entry.insertions ?? 0} −${entry.deletions ?? 0}`
      row.append(statusEl, pathBtn, stat)
      if (staged) {
        row.append(
          button(t('action.unstage'), () =>
            void mutate(t('notify.unstaged'), () =>
              request('/unstage', { method: 'POST', body: JSON.stringify({ paths: [entry.path] }) }),
            ),
          ),
        )
      } else {
        row.append(
          button(t('action.stage'), () =>
            void mutate(t('notify.staged'), () =>
              request('/stage', { method: 'POST', body: JSON.stringify({ paths: [entry.path] }) }),
            ),
          ),
        )
        if (entry.status !== '?') {
          row.append(
            button(
              t('action.discard'),
              () => {
                if (!window.confirm(t('confirm.discardPath', { path: entry.path }))) return
                void mutate(t('notify.discarded'), () =>
                  request('/discard', {
                    method: 'POST',
                    body: JSON.stringify({ paths: [entry.path], confirm: true }),
                  }),
                )
              },
              'gitp-btn danger',
            ),
          )
        } else {
          row.append(
            button(
              t('action.delete'),
              () => {
                if (!window.confirm(t('confirm.deleteUntrackedPath', { path: entry.path }))) return
                void mutate(t('notify.deletedUntracked'), () =>
                  request('/discard', {
                    method: 'POST',
                    body: JSON.stringify({ paths: [entry.path], untracked: true, confirm: true }),
                  }),
                )
              },
              'gitp-btn danger',
            ),
          )
        }
      }
      sec.append(row)
      if (expandedPath === entry.path && expandedStaged === staged) {
        const diff = el('pre', 'gitp-diff', diffText)
        sec.append(diff)
      }
    }
    return sec
  }

  async function generateCommitMessage(): Promise<void> {
    if (busy || (status?.staged.length ?? 0) === 0) return
    busy = true
    render()
    try {
      const result = await request<{ message: string; fallback?: boolean }>('/commit-message', {
        method: 'POST',
        body: '{}',
      })
      commitMessage = result.message
      if (result.fallback) {
        notify('error', t('commit.fallbackUsed'))
      } else {
        notify('success', t('commit.generated'))
      }
    } catch (err) {
      notify('error', (err as Error).message)
    } finally {
      busy = false
      render()
    }
  }

  function commitSection(s: GitStatus): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', t('section.commit')))
    const ta = el('textarea', 'gitp-textarea')
    ta.dataset.focus = 'commit-message'
    ta.placeholder = t('commit.pluginPlaceholder')
    ta.value = commitMessage
    ta.addEventListener('input', () => {
      commitMessage = ta.value
    })
    ta.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy && commitMessage.trim()) {
        e.preventDefault()
        void doCommit(s, false)
      }
    })
    const actions = el('div', 'gitp-inline')
    actions.style.marginTop = '8px'
    const commit = button(
      t.plural('commit.commitFiles', s.staged.length, { count: s.staged.length }),
      () => void doCommit(s, false),
      'gitp-btn primary',
    )
    commit.disabled = busy || !commitMessage.trim() || s.staged.length === 0
    const amend = button(
      t('confirm.amend.label'),
      () => {
        if (!window.confirm(t('commit.amendConfirm'))) return
        if (!commitMessage.trim()) return
        void doCommit(s, true)
      },
      'gitp-btn',
    )
    amend.disabled = busy || !commitMessage.trim() || s.staged.length === 0
    const generate = button(t('commit.generate'), () => void generateCommitMessage())
    generate.disabled = busy || s.staged.length === 0
    generate.title = s.staged.length === 0
      ? t('commit.generateDisabledHint')
      : t('commit.generateHint')
    actions.append(commit, amend, generate)
    sec.append(ta, actions)
    return sec
  }

  async function doCommit(s: GitStatus, amend: boolean): Promise<void> {
    if (busy || !commitMessage.trim()) return
    if (s.staged.length === 0) return
    await mutate(amend ? t('notify.amended') : t('notify.committed'), () =>
      request('/commit', {
        method: 'POST',
        body: JSON.stringify({ message: commitMessage, ...(amend ? { amend: true, confirm: true } : {}) }),
      }).then(() => {
        commitMessage = ''
      }),
    )
  }

  function branchesSection(): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', t('section.branches')))
    const select = el('select', 'gitp-input')
    for (const b of branches) {
      const opt = el('option', '', b.name)
      opt.value = b.name
      opt.selected = b.current
      select.append(opt)
    }
    const auto = el('input') as HTMLInputElement
    auto.type = 'checkbox'
    auto.checked = autoStash
    auto.addEventListener('change', () => {
      autoStash = auto.checked
    })
    const autoLabel = el('label', 'gitp-inline')
    autoLabel.append(auto, el('span', 'gitp-muted', t('worktree.autoStash')))
    const checkout = button(t('action.checkout'), () => {
      const branch = select.value
      if (!branch) return
      void mutate(t('notify.checkedOut', { branch }), () =>
        request('/checkout', {
          method: 'POST',
          body: JSON.stringify({ branch, autoStash }),
        }),
      )
    })
    const create = button(t('action.newBranch'), () => {
      if (!newBranch.trim()) return
      const name = newBranch.trim()
      void mutate(t('notify.createdBranch', { name }), () =>
        request('/branch', {
          method: 'POST',
          body: JSON.stringify({ name, checkout: true, autoStash }),
        }).then(() => {
          newBranch = ''
        }),
      )
    })
    const input = el('input', 'gitp-input') as HTMLInputElement
    input.dataset.focus = 'new-branch'
    input.placeholder = 'new-branch-name'
    input.value = newBranch
    input.addEventListener('input', () => {
      newBranch = input.value
    })
    const row = el('div', 'gitp-inline')
    row.append(select, autoLabel, checkout)
    const row2 = el('div', 'gitp-inline')
    row2.style.marginTop = '8px'
    row2.append(input, create)
    sec.append(row, row2)
    return sec
  }

  function stashSection(): HTMLElement {
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', t('section.stashes')), el('span', 'gitp-count', String(stashes.length)))
    h.append(
      el('span', 'gitp-spacer'),
      button(t('stashes.stashAll'), () =>
        void mutate(t('notify.stashed'), () =>
          request('/stash', { method: 'POST', body: JSON.stringify({ includeUntracked: true }) }),
        ),
      ),
    )
    sec.append(h)
    if (stashes.length === 0) {
      sec.append(el('div', 'gitp-empty', t('empty.noStashesPeriod')))
      return sec
    }
    for (const stash of stashes) {
      const row = el('div', 'gitp-row')
      row.append(el('span', 'gitp-branch', stash.ref), el('span', 'gitp-path', stash.message))
      row.append(
        button(t('stashes.popAction'), () =>
          void mutate(t('notify.popped'), () =>
            request('/stash-pop', { method: 'POST', body: JSON.stringify({ index: stash.index }) }),
          ),
        ),
        button(
          t('stashes.dropAction'),
          () => {
            if (!window.confirm(t('confirm.dropStashPlugin', { ref: stash.ref }))) return
            void mutate(t('notify.dropped'), () =>
              request('/stash-drop', {
                method: 'POST',
                body: JSON.stringify({ index: stash.index, confirm: true }),
              }),
            )
          },
          'gitp-btn danger',
        ),
      )
      sec.append(row)
    }
    return sec
  }

  function renderBanner(s: GitStatus): HTMLElement | null {
    if (!['merging', 'rebasing', 'cherry-picking', 'reverting', 'bisecting'].includes(s.state)) return null
    const banner = el('div', 'gitp-banner')
    banner.append(el('span', '', t('status.inProgress', { state: s.state })))
    const op = s.state === 'merging' ? '/abort-merge' : s.state === 'rebasing' ? '/abort-rebase' : null
    if (op) {
      banner.append(
        button(t('confirm.abortState', { state: s.state }), () => {
          if (!window.confirm(t('confirm.abortState', { state: s.state }))) return
          void mutate(t('notify.aborted', { state: s.state }), () =>
            request(op, { method: 'POST', body: JSON.stringify({ confirm: true }) }),
          )
        }, 'gitp-btn danger'),
      )
    }
    return banner
  }

  function remoteSection(): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', t('section.remote')))
    const row = el('div', 'gitp-inline')
    row.append(
      button(t('action.pull'), () => void mutate(t('notify.pulled'), () => request('/pull', { method: 'POST', body: '{}' }))),
      button(t('action.push'), () => void mutate(t('notify.pushed'), () => request('/push', { method: 'POST', body: '{}' }))),
      button(
        t('action.forcePush'),
        () => {
          if (!window.confirm(t('confirm.forcePush'))) return
          void mutate(t('notify.forcePushed'), () =>
            request('/push', { method: 'POST', body: JSON.stringify({ force: true, confirm: true }) }),
          )
        },
        'gitp-btn danger',
      ),
    )
    sec.append(row)
    return sec
  }

  async function toggleCommit(hash: string): Promise<void> {
    if (expandedCommit === hash) {
      expandedCommit = null
      commitFiles = []
      commitDiffText = ''
      commitDiffPath = ''
      render()
      return
    }
    expandedCommit = hash
    commitDiffText = ''
    commitDiffPath = ''
    const cached = commitCache.get(hash)
    if (cached) {
      commitFiles = cached.files
      render()
      return
    }
    commitFiles = []
    render()
    try {
      const detail = await request<GitCommitDetail>(`/commit?hash=${encodeURIComponent(hash)}`)
      commitCache.set(hash, detail)
      if (expandedCommit !== hash || disposed) return
      commitFiles = detail.files
    } catch (err) {
      if (expandedCommit === hash) notify('error', (err as Error).message)
    }
    render()
  }

  async function showCommitDiff(hash: string, path: string): Promise<void> {
    const key = `${hash}\u0000${path}`
    const cached = commitDiffCache.get(key)
    if (cached != null) {
      commitDiffPath = path
      commitDiffText = cached
      render()
      return
    }
    try {
      const diff = await request<GitDiff>(
        `/commit-file?hash=${encodeURIComponent(hash)}&path=${encodeURIComponent(path)}&full=1`,
      )
      if (expandedCommit !== hash || disposed) return
      commitDiffCache.set(key, diff.text)
      commitDiffPath = path
      commitDiffText = diff.text
      render()
    } catch (err) {
      notify('error', (err as Error).message)
    }
  }

  function commitsSection(indexByKey: Map<string, number>): HTMLElement | null {
    if (commits.length === 0) return null
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', t('section.recentCommits')), el('span', 'gitp-count', String(commits.length)))
    sec.append(h)
    for (const commit of commits) {
      const row = el('div', 'gitp-row')
      const toggle = button(commit.shortHash, () => void toggleCommit(commit.hash), 'gitp-path')
      toggle.title = commit.subject
      const subject = el('span', 'gitp-path', commit.subject)
      subject.style.cursor = 'default'
      row.append(toggle, subject, el('span', 'gitp-muted', commit.author))
      sec.append(row)
      if (expandedCommit === commit.hash) {
        if (commitFiles.length === 0) {
          sec.append(el('div', 'gitp-empty', t('commits.loadingCommitFiles')))
        }
        for (const file of commitFiles) {
          const rowIdx = indexByKey.get(selectionKey({ kind: 'commit-file', file, commitHash: commit.hash }))
          const fileRow = el('div', `gitp-row${rowIdx === selectedIdx ? ' selected' : ''}`)
          fileRow.style.paddingLeft = '26px'
          fileRow.dataset.rowKind = 'commit-file'
          fileRow.dataset.rowPath = file.path
          const fileBtn = button(file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path, () => {
            if (rowIdx != null) selectedIdx = rowIdx
            void showCommitDiff(commit.hash, file.path)
          }, 'gitp-path')
          fileRow.append(
            el('span', `gitp-status ${statusClass(file)}`, file.status || 'M'),
            fileBtn,
            el('span', 'gitp-stat', `${file.insertions ?? 0}+ ${file.deletions ?? 0}-`),
          )
          sec.append(fileRow)
          if (commitDiffPath === file.path && commitDiffText) {
            sec.append(el('pre', 'gitp-diff', commitDiffText))
          }
        }
      }
    }
    return sec
  }

  function worktreeSection(s: GitStatus): HTMLElement {
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', t('section.worktrees')), el('span', 'gitp-count', String(s.linkedWorktrees.length)))
    h.append(
      el('span', 'gitp-spacer'),
      button(t('branches.new'), () => {
        worktreeFormOpen = !worktreeFormOpen
        render()
      }),
      button(t('worktree.prune'), () => {
        if (!window.confirm(t('confirm.pruneWorktrees'))) return
        void mutate(t('notify.prunedWorktrees'), () =>
          request('/worktree-prune', { method: 'POST', body: JSON.stringify({ confirm: true }) }),
        )
      }),
    )
    sec.append(h)
    for (const wt of s.linkedWorktrees) {
      const primary = wt.path === s.repoRoot
      const row = el('div', 'gitp-row')
      row.append(el('span', 'gitp-status', primary ? '◆' : '◇'), el('span', 'gitp-path', wt.path))
      row.append(el('span', 'gitp-muted', wt.branch ?? t('status.detached')))
      if (!primary) {
        row.append(
          button(
            t('action.remove'),
            () => {
              if (!window.confirm(t('confirm.removeWorktree', { path: wt.path }))) return
              void mutate(t('notify.removedWorktree'), () =>
                request('/worktree-remove', {
                  method: 'POST',
                  body: JSON.stringify({ path: wt.path, confirm: true }),
                }),
              )
            },
            'gitp-btn danger',
          ),
        )
      }
      sec.append(row)
    }
    if (worktreeFormOpen) {
      const baseDir = ctx.cwd || s.repoRoot
      const form = el('div', 'gitp-inline gitp-wt-form')
      form.style.marginTop = '8px'
      const nameInput = el('input', 'gitp-input') as HTMLInputElement
      nameInput.dataset.focus = 'worktree-name'
      nameInput.placeholder = 'worktree-name'
      nameInput.value = worktreeName
      const branchInput = el('input', 'gitp-input') as HTMLInputElement
      branchInput.dataset.focus = 'worktree-branch'
      branchInput.placeholder = 'worktree-branch'
      branchInput.value = worktreeBranchDirty
        ? worktreeBranch
        : `worktree-${worktreeName.trim() || 'name'}`
      nameInput.addEventListener('input', () => {
        worktreeName = nameInput.value
        if (!worktreeBranchDirty) worktreeBranch = `worktree-${worktreeName.trim() || 'name'}`
        render()
      })
      branchInput.addEventListener('input', () => {
        worktreeBranchDirty = true
        worktreeBranch = branchInput.value
      })
      const create = button(t('worktree.create'), () => {
        const name = worktreeName.trim()
        if (!name) return
        const branch = worktreeBranch.trim() || `worktree-${name}`
        const path = joinPath(parentOf(baseDir), `${baseNameOf(baseDir)}-${name}`)
        void mutate(t('notify.createdWorktree', { name }), () =>
          request('/worktree', {
            method: 'POST',
            body: JSON.stringify({ path, branch, baseRef: s.branch ?? 'HEAD', newBranch: true }),
          }).then(() => {
            worktreeFormOpen = false
            worktreeName = ''
            worktreeBranch = ''
            worktreeBranchDirty = false
          }),
        )
      }, 'gitp-btn primary')
      form.append(nameInput, branchInput, create)
      sec.append(form)
      const target = el('div', 'gitp-sub')
      target.textContent = worktreeName.trim()
        ? `path ${joinPath(parentOf(baseDir), `${baseNameOf(baseDir)}-${worktreeName.trim()}`)} · base ${s.branch ?? 'HEAD'}`
        : `Creates a sibling worktree of the session directory on a new worktree-<name> branch.`
      sec.append(target)
    }
    return sec
  }

  interface FocusSnapshot {
    key: string
    start: number | null
    end: number | null
  }

  function captureFocus(): FocusSnapshot | null {
    const active = document.activeElement as HTMLElement | null
    const key = active?.dataset?.focus
    if (!key) return null
    const field = active as HTMLInputElement | HTMLTextAreaElement
    const start = typeof field.selectionStart === 'number' ? field.selectionStart : null
    const end = typeof field.selectionEnd === 'number' ? field.selectionEnd : null
    return { key, start, end }
  }

  function restoreFocus(snapshot: FocusSnapshot | null): void {
    if (!snapshot) return
    const next = body.querySelector<HTMLElement>(`[data-focus="${snapshot.key}"]`)
    if (!next) return
    next.focus()
    const field = next as HTMLInputElement | HTMLTextAreaElement
    if (snapshot.start != null && typeof field.setSelectionRange === 'function') {
      field.setSelectionRange(snapshot.start, snapshot.end ?? snapshot.start)
    }
  }

  function buildSelectable(
    unstaged: GitFileEntry[],
    staged: GitFileEntry[],
    untracked: GitFileEntry[],
  ): Selectable[] {
    const rows: Selectable[] = [
      ...unstaged.map((file) => ({ kind: 'unstaged' as const, file })),
      ...staged.map((file) => ({ kind: 'staged' as const, file })),
      ...untracked.map((file) => ({ kind: 'untracked' as const, file })),
    ]
    if (expandedCommit) {
      for (const file of commitFiles) {
        rows.push({ kind: 'commit-file', file, commitHash: expandedCommit })
      }
    }
    return rows
  }

  function handleKeyDown(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return
    }
    if (selectable.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectedIdx = Math.min(selectedIdx + 1, selectable.length - 1)
      pendingScroll = true
      render()
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectedIdx = Math.max(selectedIdx - 1, 0)
      pendingScroll = true
      render()
      return
    }
    const row = selectable[Math.min(selectedIdx, Math.max(selectable.length - 1, 0))]
    if (!row) return
    if ((e.key === 's' || e.key === 'u' || e.key === 'x') && isWriteKeyInert(row.kind)) return
    if (e.key === 's') {
      e.preventDefault()
      if (busy || row.kind === 'staged') return
      void mutate(t('notify.staged'), () =>
        request('/stage', { method: 'POST', body: JSON.stringify({ paths: [row.file.path] }) }),
      )
      return
    }
    if (e.key === 'u') {
      e.preventDefault()
      if (busy || row.kind !== 'staged') return
      void mutate(t('notify.unstaged'), () =>
        request('/unstage', { method: 'POST', body: JSON.stringify({ paths: [row.file.path] }) }),
      )
      return
    }
    if (e.key === 'x') {
      e.preventDefault()
      if (busy) return
      const untracked = row.kind === 'untracked'
      if (!window.confirm(untracked
        ? t('confirm.deleteUntrackedPathRecover', { path: row.file.path })
        : t('confirm.discardPath', { path: row.file.path }))) return
      void mutate(untracked ? t('notify.deletedUntracked') : t('notify.discarded'), () =>
        request('/discard', {
          method: 'POST',
          body: JSON.stringify({ paths: [row.file.path], untracked, confirm: true }),
        }),
      )
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (row.kind === 'commit-file') void showCommitDiff(row.commitHash, row.file.path)
      else void loadDiff(row.file, row.kind === 'staged')
    }
  }

  root.addEventListener('keydown', handleKeyDown)

  function render(): void {
    if (disposed) return
    if (status) {
      branchBadge.textContent = status.detached
        ? t('status.detached')
        : (status.branch ?? t('status.unknown'))
      sync.textContent =
        status.state !== 'clean' && status.state !== 'dirty'
          ? status.state
          : `${status.ahead}↑ ${status.behind}↓`
    } else {
      branchBadge.textContent = error ? t('status.gitError') : t('status.notRepo')
      sync.textContent = ''
    }
    refreshBtn.disabled = loading || busy
    closeBtn.disabled = false

    const focusSnapshot = captureFocus()
    body.replaceChildren()
    selectable = []

    if (loading) {
      body.append(el('div', 'gitp-empty', t('empty.loadingStatus')))
      restoreFocus(focusSnapshot)
      return
    }
    if (error) {
      body.append(el('div', 'gitp-banner', error))
    }
    if (!status) {
      body.append(el('div', 'gitp-empty', t('empty.notRepoSession')))
      restoreFocus(focusSnapshot)
      return
    }
    const banner = renderBanner(status)
    if (banner) body.append(banner)

    const filterRow = el('div', 'gitp-inline')
    const filterInput = el('input', 'gitp-input') as HTMLInputElement
    filterInput.dataset.focus = 'filter'
    filterInput.placeholder = t('filter.placeholder')
    filterInput.value = filter
    filterInput.style.flex = '1'
    filterInput.addEventListener('input', () => {
      filter = filterInput.value
      selectedIdx = 0
      render()
    })
    filterRow.append(filterInput, el('span', 'gitp-hint', t('commit.pluginHint')))
    body.append(filterRow)

    const matches = (entry: GitFileEntry) => !filter || entry.path.toLowerCase().includes(filter.toLowerCase())
    const staged = status.staged.filter(matches)
    const unstaged = status.unstaged.filter(matches)
    const untracked = status.untracked.filter(matches)
    selectable = buildSelectable(unstaged, staged, untracked)
    selectedIdx = Math.min(selectedIdx, Math.max(selectable.length - 1, 0))
    const indexByKey = new Map(selectable.map((row, i) => [selectionKey(row), i]))

    // Visual order MUST match buildSelectable()/the keyboard walk (unstaged,
    // staged, untracked) — the same order the core panel uses.
    body.append(filesSection(t('section.changes'), status.unstaged, false, unstaged, 'unstaged', indexByKey))
    if (status.staged.length > 0) {
      body.append(filesSection(t('section.staged'), status.staged, true, staged, 'staged', indexByKey))
    }
    if (status.untracked.length > 0) {
      body.append(filesSection(t('section.untracked'), status.untracked, false, untracked, 'untracked', indexByKey))
    }
    if (status.staged.length === 0 && status.unstaged.length === 0 && status.untracked.length === 0) {
      body.append(el('div', 'gitp-empty', t('empty.clean')))
    }
    if (status.staged.length > 0 || status.state === 'clean' || status.state === 'dirty') {
      body.append(commitSection(status))
    }
    const logSection = commitsSection(indexByKey)
    if (logSection) body.append(logSection)
    body.append(branchesSection(), stashSection(), remoteSection())

    body.append(worktreeSection(status))

    restoreFocus(focusSnapshot)
    if (pendingScroll) {
      pendingScroll = false
      body.querySelector('.gitp-row.selected')?.scrollIntoView?.({ block: 'nearest' })
    }
  }

  container.replaceChildren(root)
  filter = ''
  root.focus()
  render()
  void refresh()
  if (ctx.services?.watchGitSnapshot) {
    stopSnapshots = ctx.services.watchGitSnapshot(applySnapshot)
  } else {
    // Standalone-host fallback: no pushed frames, keep a bounded poll.
    pollTimer = setInterval(() => {
      if (disposed || document.hidden || busy) return
      void refresh()
    }, 5000)
  }

  return () => {
    disposed = true
    if (pollTimer) clearInterval(pollTimer)
    stopSnapshots?.()
    root.removeEventListener('keydown', handleKeyDown)
    root.remove()
  }
}
