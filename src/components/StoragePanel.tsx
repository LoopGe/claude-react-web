import { useStorageStats } from '../hooks/useStorageStats'
import { Skeleton } from './Skeleton'
import { useT } from '../i18n/useT'
import { formatBytes, formatRelativeFromMs } from '../utils/format'
import type { StorageCategoryKey } from '../../shared/storage-stats.js'

/** Category keys → dictionary keys. Explicit constants keep `t()` typed as
 *  the literal key union instead of a template-string cast. */
const CATEGORY_LABEL = {
  sessionLog: 'panel.storage.category.sessionLog',
  hookTranscript: 'panel.storage.category.hookTranscript',
  transcriptSidecar: 'panel.storage.category.transcriptSidecar',
  snapshots: 'panel.storage.category.snapshots',
  taskResults: 'panel.storage.category.taskResults',
  taskOutputs: 'panel.storage.category.taskOutputs',
  sessionSidecars: 'panel.storage.category.sessionSidecars',
  attachments: 'panel.storage.category.attachments',
} as const satisfies Record<StorageCategoryKey, string>

/** Read-only conversation storage statistics (Settings → System → Storage). */
export function StoragePanel() {
  const t = useT('settingsPanel')
  const { data, loading, error, refresh } = useStorageStats()

  if (loading && !data) {
    return (
      <div className="settings-stack">
        <div>
          <span className="settings-note">{t('panel.storage.loading')}</span>
          <Skeleton rows={3} />
        </div>
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="settings-stack">
        <div className="settings-card-error">{error}</div>
        <div>
          <button className="btn btn-sm" onClick={() => void refresh()}>
            {t('panel.storage.retry')}
          </button>
        </div>
      </div>
    )
  }
  if (!data) return null

  const errorCard = error ? <div className="settings-card-error">{error}</div> : null

  const header = (
    <div className="settings-tab-head">
      <h4>{t('panel.storage.title')}</h4>
      <button className="btn btn-sm" onClick={() => void refresh()} disabled={loading}>
        {loading ? t('panel.storage.scanning') : t('panel.storage.refresh')}
      </button>
    </div>
  )

  if (data.totals.bytes === 0) {
    return (
      <div className="settings-stack">
        {header}
        {errorCard}
        <span className="settings-note">{t('panel.storage.empty')}</span>
        <span className="settings-note">{t('panel.storage.note')}</span>
        {data.warnings.length > 0 && (
          <span className="settings-note">
            {t('panel.storage.warnings', { count: data.warnings.length })}
          </span>
        )}
      </div>
    )
  }

  return (
    <div className="settings-stack">
      {header}
      {errorCard}

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.storage.overview')}</h4>
          <span className="settings-group-desc">{t('panel.storage.overviewDesc')}</span>
        </div>
        <div className="perf-gauges">
          <span>
            {t('panel.storage.total')} <b>{formatBytes(data.totals.bytes)}</b>
          </span>
          <span>
            {t('panel.storage.sessions')} <b>{data.totals.sessions}</b>
          </span>
          <span>
            {t('panel.storage.files')} <b>{data.totals.files}</b>
          </span>
          <span>
            {t('panel.storage.scannedAt')} <b>{formatRelativeFromMs(data.scannedAt)}</b>
          </span>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.storage.categories')}</h4>
          <span className="settings-group-desc">{t('panel.storage.categoriesDesc')}</span>
        </div>
        <div className="perf-table-wrap">
          <table className="perf-table">
            <thead>
              <tr>
                <th>{t('panel.storage.col.category')}</th>
                <th>{t('panel.storage.col.size')}</th>
                <th>{t('panel.storage.col.files')}</th>
              </tr>
            </thead>
            <tbody>
              {data.categories.map((cat) => (
                <tr key={cat.key}>
                  <td>{t(CATEGORY_LABEL[cat.key])}</td>
                  <td>{formatBytes(cat.bytes)}</td>
                  <td>{cat.files}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.storage.topSessions')}</h4>
          <span className="settings-group-desc">{t('panel.storage.topSessionsDesc')}</span>
        </div>
        {data.sessions.length === 0 ? (
          <span className="settings-note">{t('panel.storage.emptySessions')}</span>
        ) : (
          <div className="perf-table-wrap">
            <table className="perf-table">
              <thead>
                <tr>
                  <th>{t('panel.storage.col.session')}</th>
                  <th>{t('panel.storage.col.cwd')}</th>
                  <th>{t('panel.storage.col.size')}</th>
                </tr>
              </thead>
              <tbody>
                {data.sessions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <div>{s.title || s.id}</div>
                      {s.title && <div className="settings-note">{s.id}</div>}
                    </td>
                    <td>{s.cwd ?? ''}</td>
                    <td>{formatBytes(s.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.sessionsTruncated && (
          <span className="settings-note">
            {t('panel.storage.truncated', { shown: data.sessions.length, total: data.sessionCount })}
          </span>
        )}
      </section>

      <span className="settings-note">{t('panel.storage.note')}</span>
      {data.warnings.length > 0 && (
        <span className="settings-note">
          {t('panel.storage.warnings', { count: data.warnings.length })}
        </span>
      )}
    </div>
  )
}
