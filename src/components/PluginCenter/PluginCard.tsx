import { useEffect, useRef } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { getAppPluginRowStatus } from '../../utils/app-plugin-status'
import { HoverHint } from '../HoverHint'
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { IconLayers } from '../icons/ToolIcons'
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
  const bundled = plugin.bundled === true
  const status = getAppPluginRowStatus(plugin)
  const toggleLabel = plugin.enabled ? `Disable ${plugin.name}` : `Enable ${plugin.name}`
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
      aria-label={`Open ${plugin.name}`}
    >
      <span className="app-plugins-name">{plugin.name}</span>
      {bundled && <StatusBadge tone="muted">Bundled</StatusBadge>}
      {applying && <StatusBadge tone="warn">Applying…</StatusBadge>}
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
                  aria-label={`Remove ${plugin.name}`}
                >
                  Remove
                </button>
              )}
            </div>
          </div>

          {plugin.description && <p className="app-plugins-desc">{plugin.description}</p>}

          <div className="app-plugins-meta">
            <span><code>{plugin.id}</code></span>
            <span>v{plugin.version}</span>
            <span>{sourceLabel(plugin.sourceMode)}</span>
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

          {bundled && (
            <p className="app-plugins-bundled-note">Ships with the app — disable to turn it off.</p>
          )}
        </div>
      </div>
    </li>
  )
}
