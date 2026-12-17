// Shared labels for connector account surfaces (card badge, detail section,
// Connectors pane). Plugin-provided copy overrides these; otherwise the client
// dictionary supplies the standard action/phase wording.

import type { TFunction } from '../../i18n/useT'
import type { StatusTone } from '../StatusBadge'
import type { ConnectorAccountClientEntry } from '../../../shared/app-plugins/connector-account.js'
import type { ConnectorAccountButtonAction, ConnectorAccountPhase } from '../../../shared/app-plugins/connector.js'

type PluginCenterT = TFunction<'pluginCenter'>

export function connectorPhaseTone(phase: ConnectorAccountPhase): StatusTone {
  switch (phase) {
    case 'connected':
      return 'accent'
    case 'connecting':
    case 'checking':
      return 'warn'
    case 'unavailable':
      return 'danger'
    default:
      return 'muted'
  }
}

export function connectorPhaseLabel(phase: ConnectorAccountPhase, t: PluginCenterT): string {
  switch (phase) {
    case 'checking':
      return t('connectorAccount.phase.checking')
    case 'connecting':
      return t('connectorAccount.phase.connecting')
    case 'connected':
      return t('connectorAccount.phase.connected')
    case 'disconnected':
      return t('connectorAccount.phase.disconnected')
    case 'unavailable':
      return t('connectorAccount.phase.unavailable')
  }
}

/** Default button label when the plugin's button carries no `label`. */
export function connectorButtonLabel(
  account: ConnectorAccountClientEntry,
  action: ConnectorAccountButtonAction,
  t: PluginCenterT,
): string {
  if (action.kind === 'cancel') return t('connectorAccount.action.cancel')
  if (action.kind === 'open-auth') return t('connectorAccount.action.openAuth')
  switch (action.operation) {
    case 'connect':
      return account.phase === 'connected'
        ? t('connectorAccount.action.reconnect')
        : t('connectorAccount.action.connect')
    case 'sign-out':
      return t('connectorAccount.action.signOut')
    case 'retry':
      return t('connectorAccount.action.retry')
    default:
      return action.operation
  }
}

/** Default confirmation copy for a button that needs one (sign-out has a
 *  built-in confirmation even when the plugin supplies no `confirm`). */
export function connectorNeedsConfirm(action: ConnectorAccountButtonAction): boolean {
  return action.kind === 'start' && action.operation === 'sign-out'
}

export function connectorConfirmCopy(
  action: ConnectorAccountButtonAction,
  name: string,
  t: PluginCenterT,
): { title: string; message: string } | null {
  if (action.kind === 'start' && action.operation === 'sign-out') {
    return {
      title: t('connectorAccount.confirm.signOutTitle', { name }),
      message: t('connectorAccount.confirm.signOutBody'),
    }
  }
  return null
}
