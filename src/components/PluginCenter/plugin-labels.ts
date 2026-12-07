import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { TFunction } from '../../i18n/useT'

export function sourceLabel(mode: AppPluginClientInfo['sourceMode'], t: TFunction<'status'>): string {
  switch (mode) {
    case 'store': return t('plugin.source.store')
    case 'dev-linked': return t('plugin.source.developer')
    case 'legacy': return t('plugin.source.legacy')
    default: return mode
  }
}
