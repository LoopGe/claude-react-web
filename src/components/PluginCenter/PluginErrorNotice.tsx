// Inline error notice shared by the Plugin Center panes, plugin detail
// sections and the Add-plugin dialog. Replaces the legacy full-bleed
// `.modal-error` strip with a contained, icon-led notice that can carry
// retry / dismiss actions.

import type { ReactNode } from 'react'
import { useT } from '../../i18n/useT'
import { IconAlertTriangle, IconX } from '../icons/ToolIcons'

export function PluginErrorNotice({
  title,
  children,
  onRetry,
  retryLabel,
  onDismiss,
}: {
  /** Optional short heading when the detail itself is a terse status, e.g. "HTTP 500". */
  title?: string
  children: ReactNode
  onRetry?: () => void
  retryLabel?: string
  onDismiss?: () => void
}) {
  const t = useT('pluginCenter')
  return (
    <div className="plugin-error-notice" role="alert">
      <span className="plugin-error-notice-icon" aria-hidden="true">
        <IconAlertTriangle size={14} />
      </span>
      <div className="plugin-error-notice-copy">
        {title && <strong className="plugin-error-notice-title">{title}</strong>}
        <span className="plugin-error-notice-message">{children}</span>
      </div>
      {(onRetry || onDismiss) && (
        <div className="plugin-error-notice-actions">
          {onRetry && (
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              {retryLabel ?? t('action.retry')}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              className="icon-btn plugin-error-notice-dismiss"
              onClick={onDismiss}
              aria-label={t('action.close')}
            >
              <IconX size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
