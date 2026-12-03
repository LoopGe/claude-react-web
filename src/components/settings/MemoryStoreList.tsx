// Read-only audit list for the session's auto-memory store (Session Settings →
// Memory). Rendered after the memory controls: it shows what is actually on
// disk — MEMORY.md stats, then one row per topic file with source / type /
// size / modified time. Fetching is read-only; nothing here can write.

import { useEffect, useState } from 'react'
import type { MemoryFileEntry, MemoryStoreResponse } from '../../../shared/memory-store'
import { api } from '../../hooks/useApi'
import { formatBytes, formatRelativeFromMs } from '../../utils/format'
import { MemoryFileDialog } from './MemoryFileDialog'

function MemoryRow({ file, onOpen }: { file: MemoryFileEntry; onOpen: () => void }) {
  return (
    <button type="button" className="memory-row" onClick={onOpen}>
      <span className="memory-row-name">{file.filename}</span>
      {file.memoryType && <span className="memory-badge">{file.memoryType}</span>}
      <span className="memory-badge muted">{file.source === 'own' ? 'This app' : 'Claude Code'}</span>
      {file.description && <span className="memory-row-desc">{file.description}</span>}
      <span className="memory-row-meta">
        {formatBytes(file.bytes)} · {formatRelativeFromMs(file.mtimeMs)}
      </span>
    </button>
  )
}

export function MemoryStoreList({
  sessionId,
  enabled,
  refreshToken,
  locked,
}: {
  sessionId: string
  /** undefined = following the project default (treated as on). */
  enabled: boolean | undefined
  /** Bumped after a settings write so the list re-reads the store. */
  refreshToken: number
  /** Provider without a host-managed memory store — no request at all. */
  locked: boolean
}) {
  const [store, setStore] = useState<MemoryStoreResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<{ source: 'own' | 'claude'; name: string } | null>(null)

  useEffect(() => {
    if (locked) return
    let live = true
    api
      .get<MemoryStoreResponse>(`/sessions/${sessionId}/memory`)
      .then((res) => {
        if (live) {
          setStore(res)
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      live = false
    }
  }, [sessionId, refreshToken, locked])

  if (locked) return null

  if (error) {
    return (
      <div className="memory-store">
        <div className="settings-error">{error}</div>
      </div>
    )
  }

  if (!store) {
    return (
      <div className="memory-store">
        <div className="memory-store-empty">Loading memory files…</div>
      </div>
    )
  }

  if (!store.available) {
    return (
      <div className="memory-store">
        <div className="memory-store-empty">
          {store.reason === 'dormant'
            ? 'No live session — resume this session to inspect its memory store.'
            : 'This provider has no app-managed memory store.'}
        </div>
      </div>
    )
  }

  return (
    <div className="memory-store">
      <div className="memory-store-head">
        <span className="memory-store-title">Files in this memory store</span>
        {enabled === false && (
          <span className="memory-store-off">Memory is off — existing files are still listed.</span>
        )}
      </div>

      <div className="memory-store-paths">
        <span>
          <span className="memory-badge muted">This app</span> <code>{store.ownDir}</code>
        </span>
        {store.claudeDir && (
          <span>
            <span className="memory-badge muted">Claude Code · read-only</span>{' '}
            <code>{store.claudeDir}</code>
          </span>
        )}
      </div>

      {store.index ? (
        <div className="memory-store-index">
          <code>MEMORY.md</code> — {store.index.lines} lines · {formatBytes(store.index.bytes)}
          {store.index.truncated && <span className="memory-badge">truncated</span>}
          <span className="memory-row-meta"> · {formatRelativeFromMs(store.index.mtimeMs)}</span>
        </div>
      ) : (
        <div className="memory-store-index empty">No MEMORY.md index yet.</div>
      )}

      {store.files.length === 0 ? (
        <div className="memory-store-empty">No topic files yet.</div>
      ) : (
        <div className="memory-store-files">
          {store.files.map((file) => (
            <MemoryRow
              key={`${file.source}:${file.filename}`}
              file={file}
              onOpen={() => setSelected({ source: file.source, name: file.filename })}
            />
          ))}
        </div>
      )}

      {selected && (
        <MemoryFileDialog
          sessionId={sessionId}
          source={selected.source}
          name={selected.name}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  )
}
