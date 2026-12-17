// Host-rendered connector account surface on a plugin's detail page. The Host
// decides phase, buttons and operation state; this component only renders the
// view and sends start/cancel/open-auth requests.

import { useCallback, useState } from 'react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { ConnectorAccountButton } from '../../../shared/app-plugins/connector.js'
import { useConnectorAccounts } from '../../app-plugins/connector-accounts'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { ConfirmDialog } from '../ConfirmDialog'
import { StatusBadge } from '../StatusBadge'
import {
  connectorButtonLabel,
  connectorConfirmCopy,
  connectorNeedsConfirm,
  connectorPhaseLabel,
  connectorPhaseTone,
} from './connector-account-shared'

interface PendingConfirm {
  title: string
  message: string
  label: string
  destructive: boolean
  operation: string
}

export function ConnectorAccountSection({ plugin }: { plugin: AppPluginClientInfo }) {
  const t = useT('pluginCenter')
  const localized = useLocalizedText()
  const { getByPlugin, startOperation, cancelOperation, openAuthorization } = useConnectorAccounts()
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [busy, setBusy] = useState(false)
  const connector = plugin.contributions.connector
  const account = getByPlugin(plugin.id)

  const runStart = useCallback(async (key: string, operation: string) => {
    setBusy(true)
    try {
      await startOperation(key, operation)
    } finally {
      setBusy(false)
    }
  }, [startOperation])

  if (!connector || !account) return null
  const pluginName = localized(connector.title) ?? localized(plugin.name) ?? plugin.id
  const title = localized(account.title) ?? t('connectorAccount.title', { name: pluginName })
  const hint = localized(account.hint) ?? t('connectorAccount.hint', { name: pluginName })
  const running = account.operation?.status === 'running'
  const failed = account.operation?.status === 'failed' ? account.operation : undefined
  const showActivation = plugin.enabled && account.phase === 'disconnected' && account.activation !== undefined
  const activationTitle = localized(account.activationCopy?.title) ?? t('connectorAccount.activation.title', { name: pluginName })
  const activationBody = localized(account.activationCopy?.body) ?? t('connectorAccount.activation.body', { name: pluginName })
  const activationConnect = localized(account.activationCopy?.connect) ?? t('connectorAccount.action.connect')

  const onButton = (button: ConnectorAccountButton) => {
    const action = button.action
    if (action.kind === 'cancel') {
      if (account.operation?.id) void cancelOperation(account.key, account.operation.id)
      return
    }
    if (action.kind === 'open-auth') {
      openAuthorization(account.key)
      return
    }
    const copy = connectorConfirmCopy(action, pluginName, t)
    const pluginConfirm = localized(button.confirm)
    const needsConfirm = connectorNeedsConfirm(action)
    if (pluginConfirm || needsConfirm) {
      setPendingConfirm({
        title: needsConfirm
          ? (copy?.title ?? t('connectorAccount.confirm.signOutTitle', { name: pluginName }))
          : t('connectorAccount.confirm.actionTitle', { name: pluginName }),
        message: pluginConfirm ?? copy?.message ?? '',
        label: localized(button.label) ?? connectorButtonLabel(account, action, t),
        destructive: needsConfirm,
        operation: action.operation,
      })
      return
    }
    void runStart(account.key, action.operation)
  }

  return (
    <>
      <section className="settings-group connector-account-section">
        <div className="settings-group-head">
          <h4>{title}</h4>
          <span className="settings-group-desc">{hint}</span>
        </div>
        <div className="settings-group-body">
          {showActivation && account.activation && (
            <div className="connector-activation" role="status">
              <div className="connector-activation-copy">
                <strong>{activationTitle}</strong>
                <span>{activationBody}</span>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void runStart(account.key, account.activation!.operation)}
              >
                {activationConnect}
              </button>
            </div>
          )}

          <div className="connector-account-status">
            <StatusBadge tone={connectorPhaseTone(account.phase)}>
              {connectorPhaseLabel(account.phase, t)}
            </StatusBadge>
            {localized(account.detail) && <span className="connector-account-detail">{localized(account.detail)}</span>}
          </div>

          {account.buttons.length > 0 && (
            <div className="connector-account-actions">
              {account.buttons.map((button) => {
                const label = localized(button.label) ?? connectorButtonLabel(account, button.action, t)
                const disabled = busy || button.disabled || (button.action.kind === 'start' && running)
                return (
                  <button
                    key={button.id}
                    type="button"
                    className="btn"
                    disabled={disabled}
                    onClick={() => onButton(button)}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          )}

          {failed && (
            <div className="connector-account-failure" role="alert">
              <span>{localized(failed.failure?.message) ?? t('connectorAccount.operationFailed')}</span>
              {failed.failure?.diagnostics && failed.failure.diagnostics.length > 0 && (
                <div className="connector-account-diagnostics">
                  <span className="connector-account-diagnostics-label">{t('connectorAccount.diagnostics')}</span>
                  <pre>{failed.failure.diagnostics.join('\n')}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {pendingConfirm && (
        <ConfirmDialog
          title={pendingConfirm.title}
          message={<p>{pendingConfirm.message}</p>}
          confirmLabel={pendingConfirm.label}
          destructive={pendingConfirm.destructive}
          busy={busy}
          onConfirm={async () => {
            const confirm = pendingConfirm
            setPendingConfirm(null)
            await runStart(account.key, confirm.operation)
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
    </>
  )
}
