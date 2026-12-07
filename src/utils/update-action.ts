// Shared result handling for the in-app update action (POST /api/update).
// One place decides which toast fires for which UpdateActionResult so the
// What's New dialog and the About tab can't drift. (The old UpdateBanner
// duplicate dies with the banner.)

import type { UpdateActionResult } from '../../shared/update-info'
import type { TFunction } from '../i18n/useT'

/** Minimal toast surface used — matches the success/info members of the
 *  useToast() handle. */
interface ToastLike {
  success: (message: string) => void
  info: (message: string) => void
}

export function reportUpdateResult(
  toast: ToastLike,
  res: UpdateActionResult,
  t: TFunction<'runtime'>,
): void {
  if (!res.performed) {
    // Server declined to install (npx / unknown) — point at the copy-command.
    toast.info(t('update.unavailable'))
    return
  }
  if (res.updateApplied) {
    // The on-disk package was verifiably upgraded — a restart applies it.
    toast.success(
      t('update.installed', {
        version: res.installedVersion ?? res.latest ?? t('update.latestVersion'),
      }),
    )
    return
  }
  toast.info(
    res.installedVersion
      ? t('update.alreadyLatest', { version: res.installedVersion })
      : t('update.unconfirmed'),
  )
}
