/** Default lifetime (ms) for transient app toasts — used by ToastProvider's
 *  default durations and by the CLI-notification path so both read as the
 *  same "informational toast" cadence. Callers can override per-toast. */
export const DEFAULT_TOAST_DURATION_MS = 8000

import type { TFunction } from '../i18n/useT'

export function notificationTooltip(
  permission: 'granted' | 'denied' | 'default' | 'unsupported',
  enabled: boolean,
  t: TFunction<'runtime'>,
): string {
  if (permission === 'unsupported') {
    // The Notification API is gated to secure contexts. When the page is
    // served over plain HTTP from a non-localhost origin (the common case
    // when connecting to a remote host by IP), the browser hides the API
    // entirely — so `unsupported` here usually means "insecure context",
    // not "ancient browser". Surface the actionable reason instead of a
    // dead-end "not supported" message.
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      return t('notify.tooltip.secureContext')
    }
    return t('notify.tooltip.unsupported')
  }
  if (permission === 'denied') return t('notify.tooltip.blocked')
  if (enabled) return t('notify.tooltip.on')
  return t('notify.tooltip.off')
}
