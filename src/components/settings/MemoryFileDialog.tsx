// Read-only preview for ONE auto-memory topic file (Session Settings →
// Memory list). Bounded server-side (64 KiB); the client never re-reads a
// path, only the source+filename the list row carried.

import { useEffect, useState } from 'react'
import type { MemoryFileResponse } from '../../../shared/memory-store'
import { api } from '../../hooks/useApi'
import { formatBytes } from '../../utils/format'
import { Overlay } from '../Overlay'
import { IconX } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'

export function MemoryFileDialog({
  sessionId,
  source,
  sourceLabel,
  name,
  onClose,
}: {
  sessionId: string
  source: 'own' | string
  /** External store display title; absent for the own store. */
  sourceLabel?: string
  name: string
  onClose: () => void
}) {
  const t = useT('settingsPanel')
  const [data, setData] = useState<MemoryFileResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    api
      .get<MemoryFileResponse>(
        `/sessions/${sessionId}/memory/file?source=${source}&name=${encodeURIComponent(name)}`,
      )
      .then((res) => {
        if (live) {
          setData(res)
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      live = false
    }
  }, [sessionId, source, name])

  return (
    <Overlay
      variant="modal"
      cardClassName="memory-file-modal"
      ariaLabel={t('memory.fileAria', { name })}
      onClose={onClose}
    >
      <div className="modal-header">
        <div className="memory-file-title">
          <span className="memory-file-name">{name}</span>
          <span className="memory-badge">{source === 'own' ? t('memory.own') : (sourceLabel ?? source)}</span>
          {data && <span className="memory-file-size">{formatBytes(data.bytes)}</span>}
        </div>
        <button className="btn-icon" aria-label={t('action.close')} onClick={onClose}>
          <IconX size={14} />
        </button>
      </div>
      {data?.truncated && (
        <div className="memory-file-note">
          {t('memory.truncated', { total: formatBytes(data.bytes) })}
        </div>
      )}
      {error ? (
        <div className="settings-error">{error}</div>
      ) : data ? (
        <pre className="memory-file-body">{data.content || t('memory.empty')}</pre>
      ) : (
        <div className="memory-file-loading">{t('state.loading')}</div>
      )}
    </Overlay>
  )
}
