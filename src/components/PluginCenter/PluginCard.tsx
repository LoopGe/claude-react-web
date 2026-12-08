import { useEffect, useRef } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { getAppPluginRowStatus } from '../../utils/app-plugin-status'
import { HoverHint } from '../HoverHint'
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { IconLayers } from '../icons/ToolIcons'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { sourceLabel } from './plugin-labels'

export function PluginCard({
  plugin,
  busy,
  applying,
  highlighted = false,
  onOpen,
  onToggleEnabled,
  onRequestRemove,
}: {
  plugin: AppPluginClientInfo
  busy: boolean
  applying: boolean
  highlighted?: boolean
  onOpen: () => void
  onToggleEnabled: (enabled: boolean) => void
  onRequestRemove: () => void
}) {
  const text = useLocalizedText()
  const tStatus = useT('status')
  const t = useT('pluginCenter')
  const name = text(plugin.name) ?? plugin.id
  const bundled = plugin.bundled === true
  const status = getAppPluginRowStatus(plugin, tStatus)
  const toggleLabel = plugin.enabled
    ? t('card.disable', { name })
    : t('card.enable', { name })
  const titleRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (highlighted) titleRef.current?.focus()
  }, [highlighted])

  const title = (
    <button
      type="button"
      ref={titleRef}
      className="app-plugins-row-toggle"
      onClick={onOpen}
      aria-label={t('card.openAria', { name })}
    >
      <span className="app-plugins-name">{name}</span>
      {applying && <StatusBadge tone="warn">{t('card.applying')}</StatusBadge>}
      <span role="status" aria-live="polite">
        <StatusBadge tone={status.runtime.tone}>{status.runtime.label}</StatusBadge>
      </span>
    </button>
  )

  return (
    <li
      className={`app-plugins-row${!plugin.compatible ? ' app-plugins-row-error' : ''}${highlighted ? ' app-plugins-row-highlight' : ''}`}
      data-plugin-id={plugin.id}
    >
      <div className="app-plugins-card">
        <span className="app-plugins-card-icon" aria-hidden="true"><IconLayers size={18} /></span>
        <div className="app-plugins-card-main">
          <div className="app-plugins-row-head">
            {status.runtime.hint
              ? <HoverHint label={status.runtime.hint}>{title}</HoverHint>
              : title}
          </div>

          {text(plugin.description) && <p className="app-plugins-desc">{text(plugin.description)}</p>}

          <div className="app-plugins-meta">
            <span><code>{plugin.id}</code></span>
            <span>{t('card.version', { version: plugin.version })}</span>
            <span>{sourceLabel(plugin.sourceMode, tStatus)}</span>
            {plugin.publisher && <span>{plugin.publisher}</span>}
            <HoverHint label={status.files.hint}>
              <span tabIndex={0} className={status.files.tone === 'danger' ? 'app-plugins-err' : undefined}>
                {status.files.label}
              </span>
            </HoverHint>
          </div>

          {status.reason && (
            <div
              role={status.reason.tone === 'danger' ? 'alert' : 'status'}
              aria-live="polite"
              className={`app-plugins-reason app-plugins-reason-${status.reason.tone}`}
            >
              <span>{status.reason.text}</span>
              {status.reason.detail && <span className="app-plugins-reason-detail">{status.reason.detail}</span>}
            </div>
          )}
        </div>

        <div className="app-plugins-row-actions">
          <Switch
            checked={plugin.enabled}
            label={toggleLabel}
            disabled={busy || (!plugin.enabled && !plugin.compatible)}
            onChange={onToggleEnabled}
          />
          {!bundled && (
            <button
              className="btn"
              disabled={busy}
              onClick={onRequestRemove}
              aria-label={t('card.removeAria', { name })}
            >
              {t('card.remove')}
            </button>
          )}
        </div>
      </div>
    </li>
  )
}
