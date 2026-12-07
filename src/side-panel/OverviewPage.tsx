// Side-panel overview: cards that summarize the shown session. Each card is a
// second view of data the Chat already has; nothing here is a new source.

import { useSyncExternalStore, useCallback } from 'react'
import type { SessionInfo } from '../types'
import { useGitStatus } from '../hooks/useGitStatus'
import { useResourcePaneStore } from '../resources/context'
import { TabGlyph } from '../resources/ResourceModal'
import { resourceTabLabels } from '../resources/tab-labels'

function Card({ title, aside, children }: { title: string; aside?: string; children: React.ReactNode }) {
  return (
    <section className="side-card">
      <header className="side-card-head">
        <h3>{title}</h3>
        {aside && <span className="side-card-aside">{aside}</span>}
      </header>
      <div className="side-card-body">{children}</div>
    </section>
  )
}

function EnvironmentCard({ session }: { session: SessionInfo }) {
  const git = useGitStatus(session.cwd, session.id, { enabled: !!session.cwd })
  const status = git.data
  const changed = status?.isRepo
    ? new Set([...status.staged, ...status.unstaged, ...status.untracked].map((f) => f.path)).size
    : 0
  const branch = status?.isRepo ? (status.branch ?? (status.detached ? 'detached HEAD' : '—')) : null
  return (
    <Card title="Environment" aside={branch ?? undefined}>
      <dl className="side-kv">
        <dt>Directory</dt>
        <dd title={session.cwd}>{session.cwd || '—'}</dd>
        <dt>Model</dt>
        <dd>{session.model || '—'}</dd>
        <dt>Mode</dt>
        <dd>{session.permissionMode || '—'}</dd>
        {status?.isRepo && (
          <>
            <dt>Branch</dt>
            <dd>
              {branch}
              {(status.ahead > 0 || status.behind > 0) && ` · ↑${status.ahead} ↓${status.behind}`}
            </dd>
            <dt>Changes</dt>
            <dd>{changed === 0 ? 'clean' : `${changed} file${changed === 1 ? '' : 's'}`}</dd>
          </>
        )}
        {status && !status.isRepo && (
          <>
            <dt>Git</dt>
            <dd>not a repository</dd>
          </>
        )}
      </dl>
    </Card>
  )
}

function OpenResourcesCard({ sessionId }: { sessionId: string }) {
  const store = useResourcePaneStore()
  const getSnapshot = useCallback(() => store.getState(sessionId), [store, sessionId])
  const state = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
  const tabs = state.tabs.filter((tab) => tab.kind !== 'page')
  const labels = resourceTabLabels(tabs)
  return (
    <Card title="Open previews" aside={tabs.length > 0 ? String(tabs.length) : undefined}>
      {tabs.length === 0 ? (
        <p className="side-card-empty">Files, diffs and agents you open from the chat appear here.</p>
      ) : (
        <ul className="side-list">
          {tabs.map((tab, index) => (
            <li key={tab.id}>
              <button type="button" className="side-list-row" onClick={() => store.focus(sessionId, tab.id)}>
                <TabGlyph address={tab.address} />
                <span className="side-list-text">{labels[index]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

export function OverviewPage({ session }: { session: SessionInfo }) {
  return (
    <div className="side-page side-page-overview">
      <EnvironmentCard session={session} />
      <OpenResourcesCard sessionId={session.id} />
    </div>
  )
}
