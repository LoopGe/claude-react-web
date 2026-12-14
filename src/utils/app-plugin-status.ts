import type { AppPluginClientInfo, PluginRuntimeState } from '../../shared/app-plugins/runtime-state.js'
import type { TFunction } from '../i18n/useT'

export type AppPluginStatusTone = 'muted' | 'warn' | 'danger' | 'accent'

export interface AppPluginRowStatus {
  intent: { label: string; tone: 'muted' }
  files: { label: string; tone: 'muted' | 'danger'; hint: string }
  runtime: { label: string; tone: AppPluginStatusTone; hint?: string }
  reason: { text: string; detail: string | null; tone: 'warn' | 'danger' } | null
}

function runtimeStatus(
  state: PluginRuntimeState,
  t: TFunction<'status'>,
): { label: string; tone: AppPluginStatusTone; hint?: string } {
  switch (state) {
    case 'disabled':
    case 'inactive':
      return { label: t('plugin.runtime.notRunning'), tone: 'muted' }
    case 'activating':
      return { label: t('plugin.runtime.starting'), tone: 'accent' }
    case 'active':
      return { label: t('plugin.runtime.running'), tone: 'accent', hint: t('plugin.runtime.runningHint') }
    case 'deactivating':
      return { label: t('plugin.runtime.stopping'), tone: 'muted' }
    case 'crashed':
      return { label: t('plugin.runtime.crashed'), tone: 'danger' }
    case 'quarantined':
      return { label: t('plugin.runtime.quarantined'), tone: 'danger' }
    case 'incompatible':
      return { label: t('plugin.runtime.incompatible'), tone: 'warn' }
    case 'permission-required':
      return { label: t('plugin.runtime.permissionRequired'), tone: 'warn' }
    case 'corrupted':
      return { label: t('plugin.runtime.corrupted'), tone: 'danger' }
  }
}

function reasonFor(
  state: PluginRuntimeState,
  t: TFunction<'status'>,
  pendingConsent?: { version: string },
): { text: string; tone: 'warn' | 'danger' } | null {
  switch (state) {
    case 'crashed':
      return { text: t('plugin.reason.crashed'), tone: 'danger' }
    case 'quarantined':
      return { text: t('plugin.reason.quarantined'), tone: 'danger' }
    case 'incompatible':
      return { text: t('plugin.reason.incompatible'), tone: 'warn' }
    case 'permission-required':
      return {
        text: pendingConsent?.version
          ? t('plugin.reason.pendingConsent', { version: pendingConsent.version })
          : t('plugin.reason.permissionRequired'),
        tone: 'warn',
      }
    case 'corrupted':
      return { text: t('plugin.reason.corrupted'), tone: 'danger' }
    default:
      return null
  }
}

/** Project the persisted intent and last validation/runtime outcomes into row
 * copy. No filesystem or process probe happens here: `active` is the host's
 * last confirmed activation, and a non-corrupted state only means no file
 * error is currently recorded. */
export function getAppPluginRowStatus(
  plugin: Pick<AppPluginClientInfo, 'enabled' | 'runtimeState' | 'lastError' | 'pendingConsent'>,
  t: TFunction<'status'>,
): AppPluginRowStatus {
  const state = plugin.runtimeState
  const reason = reasonFor(state, t, plugin.pendingConsent)
  return {
    intent: { label: plugin.enabled ? t('plugin.intent.enabled') : t('plugin.intent.disabled'), tone: 'muted' },
    files:
      state === 'incompatible'
        ? {
            label: t('plugin.files.manifestReadable.label'),
            tone: 'muted',
            hint: t('plugin.files.manifestReadable.hint'),
          }
        : state === 'corrupted'
          ? {
              label: t('plugin.files.checkFailed.label'),
              tone: 'danger',
              hint: t('plugin.files.checkFailed.hint'),
            }
          : {
              label: t('plugin.files.none.label'),
              tone: 'muted',
              hint: t('plugin.files.none.hint'),
            },
    runtime: runtimeStatus(state, t),
    reason: reason ? { ...reason, detail: plugin.lastError ?? null } : null,
  }
}
