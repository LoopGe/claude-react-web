// git-panel.claude-react-web — client-only Git workbench.
//
// The host hands this plugin a DOM container and a session-scoped context;
// every operation goes through the SAME canonical HTTP API as the core panel
// (`/api/sessions/:id/git/*`). There is deliberately no import of
// `server/git`, `git-tools`, or any React/app module: the plugin is
// self-contained, so disabling it (or disabling git-tools) cannot break the
// other surface.

interface PanelContext {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  close: () => void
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

const STYLE_ID = 'git-panel-plugin-styles'

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.gitp-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg-panel,var(--bg));color:var(--fg);font:inherit}
.gitp-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border);flex:0 0 auto}
.gitp-title{font-weight:600;font-size:13px;display:flex;align-items:center;gap:6px}
.gitp-branch{font-family:var(--font-mono,monospace);font-size:12px;padding:2px 6px;border:1px solid var(--border);border-radius:6px}
.gitp-muted{color:var(--fg-muted);font-size:11px}
.gitp-spacer{flex:1}
.gitp-btn{border:1px solid var(--border);background:var(--bg-elevated,transparent);color:var(--fg);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;cursor:pointer}
.gitp-btn:hover:not(:disabled){background:var(--bg-hover)}
.gitp-btn:disabled{opacity:.45;cursor:default}
.gitp-btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg,#fff)}
.gitp-btn.danger{color:var(--danger,#e5484d)}
.gitp-body{flex:1;min-height:0;overflow:auto;padding:12px 14px 24px}
.gitp-sec{margin-bottom:16px}
.gitp-sec h3{margin:0 0 8px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:8px}
.gitp-count{color:var(--fg-muted);font-weight:400}
.gitp-row{display:flex;align-items:center;gap:8px;padding:5px 4px;border-bottom:1px solid var(--border-subtle,var(--border));font-size:12px}
.gitp-row:hover{background:var(--bg-hover)}
.gitp-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono,monospace);cursor:pointer;text-align:left;background:none;border:0;color:inherit;padding:0}
.gitp-stat{font-family:var(--font-mono,monospace);font-size:11px;color:var(--fg-muted)}
.gitp-status{width:16px;text-align:center;font-family:var(--font-mono,monospace);font-weight:600}
.gitp-status.modified{color:#d29922}.gitp-status.added{color:#3fb950}.gitp-status.deleted{color:#e5484d}.gitp-status.untracked{color:#8b949e}
.gitp-diff{margin:4px 0 8px 18px;max-height:320px;overflow:auto;background:var(--bg-code,#111);border:1px solid var(--border);border-radius:6px;padding:8px;white-space:pre;font-family:var(--font-mono,monospace);font-size:11px;line-height:1.45}
.gitp-empty{color:var(--fg-muted);font-size:12px;padding:6px 4px}
.gitp-banner{display:flex;align-items:center;gap:8px;padding:8px 10px;margin-bottom:10px;border:1px solid var(--warning,#d29922);border-radius:6px;font-size:12px}
.gitp-textarea{width:100%;box-sizing:border-box;min-height:64px;resize:vertical;background:var(--bg-input,var(--bg));color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:8px;font:inherit;font-size:12px}
.gitp-input{background:var(--bg-input,var(--bg));color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:4px 8px;font:inherit;font-size:12px;min-width:0}
.gitp-inline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.gitp-toast{position:fixed;right:18px;bottom:18px;z-index:10000;max-width:420px;padding:8px 12px;border-radius:6px;border:1px solid var(--border);background:var(--bg-elevated,#222);font-size:12px;box-shadow:0 6px 24px rgba(0,0,0,.35)}
.gitp-toast.error{border-color:var(--danger,#e5484d)}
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

function statusLetter(entry: GitFileEntry): string {
  return entry.status || 'M'
}

function statusClass(entry: GitFileEntry): string {
  if (entry.status === 'A') return 'added'
  if (entry.status === 'D') return 'deleted'
  if (entry.status === '?' || entry.status === '!') return 'untracked'
  return 'modified'
}

export default {
  activate(host: { registerPanel(id: string, mount: (container: HTMLElement, ctx: PanelContext) => () => void): () => void }) {
    return host.registerPanel('git', mount)
  },
}

function mount(container: HTMLElement, ctx: PanelContext): () => void {
  injectStyles()
  let status: GitStatus | null = null
  let branches: GitBranch[] = []
  let stashes: GitStash[] = []
  let commits: GitCommit[] = []
  let loading = true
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
  let disposed = false
  let pollTimer: ReturnType<typeof setInterval> | undefined

  const root = el('div', 'git-panel gitp-root')
  const head = el('div', 'gitp-head')
  const title = el('div', 'gitp-title')
  title.append(el('span', '', 'Git'))
  const branchBadge = el('span', 'gitp-branch', '…')
  const sync = el('span', 'gitp-muted', '')
  const refreshBtn = button('Refresh', () => void refresh())
  const closeBtn = button('Close', () => ctx.close())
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
      throw new Error(detail || `Git request failed (HTTP ${res.status})`)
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

  async function refresh(): Promise<void> {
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
      error = (err as Error).message
    } finally {
      loading = false
      render()
    }
  }

  async function mutate(label: string, fn: () => Promise<unknown>): Promise<void> {
    if (busy) return
    busy = true
    error = null
    render()
    try {
      await fn()
      showToast(label)
      await refresh()
    } catch (err) {
      error = (err as Error).message
      showToast(error, true)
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
    diffText = 'Loading diff…'
    render()
    try {
      const diff = await request<GitDiff>(
        `/diff?path=${encodeURIComponent(entry.path)}&staged=${staged ? '1' : '0'}&full=1`,
      )
      if (disposed || expandedPath !== entry.path) return
      diffText = diff.isBinary ? 'Binary file — no textual diff.' : diff.text || '(no diff)'
    } catch (err) {
      diffText = `Could not load diff: ${(err as Error).message}`
    }
    render()
  }

  function filesSection(label: string, files: GitFileEntry[], staged: boolean): HTMLElement {
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', label), el('span', 'gitp-count', String(files.length)))
    if (files.length > 0) {
      h.append(
        el('span', 'gitp-spacer'),
        button(
          staged ? 'Unstage all' : 'Stage all',
          () =>
            void mutate(staged ? 'Unstaged all' : 'Staged all', () =>
              request(staged ? '/unstage' : '/stage', {
                method: 'POST',
                body: JSON.stringify({ paths: files.map((f) => f.path) }),
              }),
            ),
        ),
      )
    }
    sec.append(h)
    if (files.length === 0) {
      sec.append(el('div', 'gitp-empty', 'Nothing here.'))
      return sec
    }
    for (const entry of files) {
      const row = el('div', 'gitp-row')
      const statusEl = el('span', `gitp-status ${statusClass(entry)}`, statusLetter(entry))
      const pathBtn = button(entry.renamedFrom ? `${entry.renamedFrom} → ${entry.path}` : entry.path, () => void loadDiff(entry, staged), 'gitp-path')
      pathBtn.title = 'Show diff'
      const stat = el('span', 'gitp-stat')
      if (entry.insertions || entry.deletions) stat.textContent = `+${entry.insertions ?? 0} −${entry.deletions ?? 0}`
      row.append(statusEl, pathBtn, stat)
      if (staged) {
        row.append(
          button('Unstage', () =>
            void mutate('Unstaged', () =>
              request('/unstage', { method: 'POST', body: JSON.stringify({ paths: [entry.path] }) }),
            ),
          ),
        )
      } else {
        row.append(
          button('Stage', () =>
            void mutate('Staged', () =>
              request('/stage', { method: 'POST', body: JSON.stringify({ paths: [entry.path] }) }),
            ),
          ),
        )
        if (entry.status !== '?') {
          row.append(
            button(
              'Discard',
              () => {
                if (!window.confirm(`Discard changes in ${entry.path}? This cannot be undone.`)) return
                void mutate('Discarded', () =>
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
              'Delete',
              () => {
                if (!window.confirm(`Delete untracked file ${entry.path}?`)) return
                void mutate('Deleted untracked file', () =>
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
      showToast(result.fallback
        ? 'Used a local fallback message — edit before committing.'
        : 'Generated a commit message from the staged diff.',
        Boolean(result.fallback))
    } catch (err) {
      showToast((err as Error).message, true)
    } finally {
      busy = false
      render()
    }
  }

  function commitSection(s: GitStatus): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', 'Commit'))
    const ta = el('textarea', 'gitp-textarea')
    ta.placeholder = 'Commit message'
    ta.value = commitMessage
    ta.addEventListener('input', () => {
      commitMessage = ta.value
    })
    const actions = el('div', 'gitp-inline')
    actions.style.marginTop = '8px'
    const commit = button(
      `Commit ${s.staged.length} file${s.staged.length === 1 ? '' : 's'}`,
      () => {
        if (!commitMessage.trim()) return
        void mutate('Committed', () =>
          request('/commit', {
            method: 'POST',
            body: JSON.stringify({ message: commitMessage }),
          }).then(() => {
            commitMessage = ''
          }),
        )
      },
      'gitp-btn primary',
    )
    commit.disabled = busy || !commitMessage.trim() || s.staged.length === 0
    const amend = button(
      'Amend',
      () => {
        if (!window.confirm('Amend the previous commit? This rewrites its hash.')) return
        if (!commitMessage.trim()) return
        void mutate('Amended', () =>
          request('/commit', {
            method: 'POST',
            body: JSON.stringify({ message: commitMessage, amend: true, confirm: true }),
          }).then(() => {
            commitMessage = ''
          }),
        )
      },
      'gitp-btn',
    )
    amend.disabled = busy || !commitMessage.trim() || s.staged.length === 0
    const generate = button('Generate', () => void generateCommitMessage())
    generate.disabled = busy || s.staged.length === 0
    generate.title = s.staged.length === 0
      ? 'Stage some changes first to generate a commit message'
      : 'Generate a Conventional Commit message from the staged diff'
    actions.append(commit, amend, generate)
    sec.append(ta, actions)
    return sec
  }

  function branchesSection(): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', 'Branches'))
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
    autoLabel.append(auto, el('span', 'gitp-muted', 'auto-stash'))
    const checkout = button('Checkout', () => {
      const branch = select.value
      if (!branch) return
      void mutate(`Checked out ${branch}`, () =>
        request('/checkout', {
          method: 'POST',
          body: JSON.stringify({ branch, autoStash }),
        }),
      )
    })
    const create = button('New branch', () => {
      if (!newBranch.trim()) return
      const name = newBranch.trim()
      void mutate(`Created ${name}`, () =>
        request('/branch', {
          method: 'POST',
          body: JSON.stringify({ name, checkout: true, autoStash }),
        }).then(() => {
          newBranch = ''
        }),
      )
    })
    const input = el('input', 'gitp-input') as HTMLInputElement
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
    h.append(el('span', '', 'Stashes'), el('span', 'gitp-count', String(stashes.length)))
    h.append(
      el('span', 'gitp-spacer'),
      button('Stash all', () =>
        void mutate('Stashed changes', () =>
          request('/stash', { method: 'POST', body: JSON.stringify({ includeUntracked: true }) }),
        ),
      ),
    )
    sec.append(h)
    if (stashes.length === 0) {
      sec.append(el('div', 'gitp-empty', 'No stashes.'))
      return sec
    }
    for (const stash of stashes) {
      const row = el('div', 'gitp-row')
      row.append(el('span', 'gitp-branch', stash.ref), el('span', 'gitp-path', stash.message))
      row.append(
        button('Pop', () =>
          void mutate('Popped stash', () =>
            request('/stash-pop', { method: 'POST', body: JSON.stringify({ index: stash.index }) }),
          ),
        ),
        button(
          'Drop',
          () => {
            if (!window.confirm(`Drop ${stash.ref}? This deletes the stash entry.`)) return
            void mutate('Dropped stash', () =>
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
    banner.append(el('span', '', `${s.state} in progress`))
    const op = s.state === 'merging' ? '/abort-merge' : s.state === 'rebasing' ? '/abort-rebase' : null
    if (op) {
      banner.append(
        button(`Abort ${s.state}`, () => {
          if (!window.confirm(`Abort ${s.state}?`)) return
          void mutate(`Aborted ${s.state}`, () =>
            request(op, { method: 'POST', body: JSON.stringify({ confirm: true }) }),
          )
        }, 'gitp-btn danger'),
      )
    }
    return banner
  }

  function remoteSection(): HTMLElement {
    const sec = el('section', 'gitp-sec')
    sec.append(el('h3', '', 'Remote'))
    const row = el('div', 'gitp-inline')
    row.append(
      button('Pull', () => void mutate('Pulled', () => request('/pull', { method: 'POST', body: '{}' }))),
      button('Push', () => void mutate('Pushed', () => request('/push', { method: 'POST', body: '{}' }))),
      button(
        'Force push',
        () => {
          if (!window.confirm('Force push? This can overwrite remote history.')) return
          void mutate('Force-pushed', () =>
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
    commitFiles = []
    commitDiffText = ''
    commitDiffPath = ''
    render()
    try {
      const detail = await request<GitCommitDetail>(`/commit?hash=${encodeURIComponent(hash)}`)
      if (expandedCommit !== hash || disposed) return
      commitFiles = detail.files
    } catch (err) {
      if (expandedCommit === hash) showToast((err as Error).message, true)
    }
    render()
  }

  async function showCommitDiff(hash: string, path: string): Promise<void> {
    try {
      const diff = await request<GitDiff>(
        `/commit-file?hash=${encodeURIComponent(hash)}&path=${encodeURIComponent(path)}&full=1`,
      )
      if (expandedCommit !== hash || disposed) return
      commitDiffPath = path
      commitDiffText = diff.text
      render()
    } catch (err) {
      showToast((err as Error).message, true)
    }
  }

  function commitsSection(): HTMLElement | null {
    if (commits.length === 0) return null
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', 'Recent commits'), el('span', 'gitp-count', String(commits.length)))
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
        for (const file of commitFiles) {
          const fileRow = el('div', 'gitp-row')
          fileRow.style.paddingLeft = '26px'
          const fileBtn = button(file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path, () =>
            void showCommitDiff(commit.hash, file.path), 'gitp-path')
          fileRow.append(
            el('span', `gitp-status ${statusClass(file as GitFileEntry)}`, file.status || 'M'),
            fileBtn,
            el('span', 'gitp-stat', `${file.insertions ?? 0}+ ${file.deletions ?? 0}-`),
          )
          sec.append(fileRow)
          if (commitDiffPath === file.path && commitDiffText) {
            sec.append(el('pre', 'gitp-diff', commitDiffText))
          }
        }
        if (commitFiles.length === 0) sec.append(el('div', 'gitp-empty', 'Loading commit files…'))
      }
    }
    return sec
  }

  function worktreeSection(s: GitStatus): HTMLElement {
    const sec = el('section', 'gitp-sec')
    const h = el('h3')
    h.append(el('span', '', 'Worktrees'), el('span', 'gitp-count', String(s.linkedWorktrees.length)))
    h.append(
      el('span', 'gitp-spacer'),
      button('Prune stale', () => {
        if (!window.confirm('Prune stale worktree records?')) return
        void mutate('Pruned worktrees', () =>
          request('/worktree-prune', { method: 'POST', body: JSON.stringify({ confirm: true }) }),
        )
      }),
    )
    sec.append(h)
    for (const wt of s.linkedWorktrees) {
      const primary = wt.path === s.repoRoot
      const row = el('div', 'gitp-row')
      row.append(el('span', 'gitp-status', primary ? '◆' : '◇'), el('span', 'gitp-path', wt.path))
      row.append(el('span', 'gitp-muted', wt.branch ?? 'detached'))
      if (!primary) {
        row.append(
          button(
            'Remove',
            () => {
              if (!window.confirm(`Remove worktree ${wt.path}?`)) return
              void mutate('Removed worktree', () =>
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
    return sec
  }

  function render(): void {
    if (disposed) return
    if (status) {
      branchBadge.textContent = status.detached ? 'detached' : (status.branch ?? 'unknown')
      sync.textContent =
        status.state !== 'clean' && status.state !== 'dirty'
          ? status.state
          : `${status.ahead}↑ ${status.behind}↓`
    } else {
      branchBadge.textContent = error ? 'git error' : 'not a repo'
      sync.textContent = ''
    }
    refreshBtn.disabled = loading || busy
    closeBtn.disabled = false
    body.replaceChildren()

    if (loading) {
      body.append(el('div', 'gitp-empty', 'Loading Git status…'))
      return
    }
    if (error) {
      body.append(el('div', 'gitp-banner', error))
    }
    if (!status) {
      body.append(el('div', 'gitp-empty', 'This session working directory is not a Git repository.'))
      return
    }
    const banner = renderBanner(status)
    if (banner) body.append(banner)

    const filterRow = el('div', 'gitp-inline')
    const filterInput = el('input', 'gitp-input') as HTMLInputElement
    filterInput.placeholder = 'Filter files…'
    filterInput.value = filter
    filterInput.style.flex = '1'
    filterInput.addEventListener('input', () => {
      filter = filterInput.value
      const cursor = filterInput.selectionStart
      render()
      const next = body.querySelector<HTMLInputElement>('input.gitp-input')
      next?.focus()
      if (cursor != null) next?.setSelectionRange(cursor, cursor)
    })
    filterRow.append(filterInput)
    body.append(filterRow)

    const matches = (entry: GitFileEntry) => !filter || entry.path.toLowerCase().includes(filter.toLowerCase())
    const staged = status.staged.filter(matches)
    const unstaged = status.unstaged.filter(matches)
    const untracked = status.untracked.filter(matches)

    if (staged.length) body.append(filesSection('Staged', staged, true))
    body.append(filesSection('Changes', unstaged, false))
    if (untracked.length) body.append(filesSection('Untracked', untracked, false))
    if (!staged.length && !unstaged.length && !untracked.length) {
      body.append(el('div', 'gitp-empty', 'Working tree clean.'))
    }
    if (status.staged.length > 0 || status.state === 'clean' || status.state === 'dirty') {
      body.append(commitSection(status))
    }
    const logSection = commitsSection()
    if (logSection) body.append(logSection)
    body.append(branchesSection(), stashSection(), remoteSection(), worktreeSection(status))
  }

  container.replaceChildren(root)
  filter = ''
  render()
  void refresh()
  pollTimer = setInterval(() => {
    if (disposed || document.hidden || busy) return
    void refresh()
  }, 5000)

  return () => {
    disposed = true
    if (pollTimer) clearInterval(pollTimer)
    root.remove()
  }
}
