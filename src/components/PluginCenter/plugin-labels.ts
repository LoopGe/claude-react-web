import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'

export function sourceLabel(mode: AppPluginClientInfo['sourceMode']): string {
  switch (mode) {
    case 'store': return 'Store copy'
    case 'dev-linked': return 'Developer link'
    case 'legacy': return 'Legacy location'
    default: return mode
  }
}
