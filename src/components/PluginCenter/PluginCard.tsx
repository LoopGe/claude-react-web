import { useEffect, useRef } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { getAppPluginRowStatus } from '../../utils/app-plugin-status'
import type { ContextMenuItem } from '../ContextMenu'
import { HoverHint } from '../HoverHint'
import { StatusBadge } from '../StatusBadge'
import { Switch } from '../Switch'
import { IconInfo, IconLayers, IconTrash } from '../icons/ToolIcons'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { RowMenu } from '../RowMenu'
import { sourceLabel } from './plugin-labels'
import { useConnectorAccounts } from '../../app-plugins/connector-accounts'
import { connectorPhaseLabel, connectorPhaseTone } from './connector-account-shared'
import { PluginAssetIcon } from './PluginIcon'
import { installedPluginIconSrc } from './plugin-icon-url'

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
  const { getByPlugin } = useConnectorAccounts()
  const name = text(plugin.name) ?? plugin.id
  const bundled = plugin.bundled === true
  const status = getAppPluginRowStatus(plugin, tStatus)
  const connectorAccount = getByPlugin(plugin.id)
  const showConnectorBadge =
    plugin.enabled && plugin.contributions.connector !== undefined && connectorAccount !== undefined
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
      {showConnectorBadge && connectorAccount && (
        <span role="status" aria-live="polite" aria-label={t('connectorAccount.badgeAria', { name })}>
          <StatusBadge tone={connectorPhaseTone(connectorAccount.phase)}>
            {connectorPhaseLabel(connectorAccount.phase, t)}
          </StatusBadge>
        </span>
      )}
      <span role="status" aria-live="polite">
        <StatusBadge tone={status.runtime.tone}>{status.runtime.label}</StatusBadge>
      </span>
    </button>
  )

  // Normal file diagnostics are noise in a summary row; keep them for the
  // states where the file check itself is the problem. Everything else stays
  // in the detail page's Source section.
  const showFilesStatus = plugin.runtimeState === 'incompatible' || status.files.tone === 'danger'

  const menuItems: ContextMenuItem[] = [
    {
      label: t('card.details'),
      icon: <IconInfo size={14} />,
      onClick: onOpen,
    },
    ...(!bundled
      ? [{
          label: `${t('page.removeConfirm')}…`,
          icon: <IconTrash size={14} />,
          danger: true,
          disabled: busy,
          onClick: onRequestRemove,
        }]
      : []),
  ]

  return (
    <li
      className={`app-plugins-row${!plugin.compatible ? ' app-plugins-row-error' : ''}${highlighted ? ' app-plugins-row-highlight' : ''}`}
      data-plugin-id={plugin.id}
    >
      <div className="app-plugins-card app-plugins-card--menu-track">
        <span className="app-plugins-card-icon" aria-hidden="true">
          <PluginAssetIcon src={installedPluginIconSrc(plugin)} fallback={<IconLayers size={20} />} />
        </span>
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
            {plugin.pendingUpdate && plugin.desiredVersion && !plugin.pendingConsent && (
              <span className="app-plugins-pending">
                {t('card.pendingVersion', { version: plugin.desiredVersion })}
              </span>
            )}
            {showFilesStatus && (
              <HoverHint label={status.files.hint}>
                <span tabIndex={0} className={status.files.tone === 'danger' ? 'app-plugins-err' : undefined}>
                  {status.files.label}
                </span>
              </HoverHint>
            )}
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
        </div>

        {!bundled
          ? <RowMenu label={t('card.moreAria', { name })} items={menuItems} disabled={busy} />
          : <span className="app-plugins-row-menu-slot" aria-hidden="true" />}
      </div>
    </li>
  )
}
