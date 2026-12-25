// Shared code→copy mapper for Phase C-2 permission-collaboration errors.
// Both the Team page's writeErrorMessage (direct member mode changes) and the
// Team approvals card (approve/reject decisions) surface the same TEAM_PERMISSION_*
// failures, so the switch lives here once.

import type { TFunction } from '../i18n/useT'

/** Localized text for a TEAM_PERMISSION_* failure, or null when the error is
 *  not one of the permission-collaboration codes (callers keep their own
 *  fallback copy). */
export function teamPermissionErrorText(t: TFunction<'chat'>, err: unknown): string | null {
  const code = (err as { code?: string }).code
  const detail = err instanceof Error ? err.message : String(err)
  switch (code) {
    case 'TEAM_PERMISSION_INVALID':
      return t('team.error.permissionInvalid')
    case 'TEAM_PERMISSION_PINNED':
      return t('team.error.permissionPinned')
    case 'TEAM_PERMISSION_NOT_FOUND':
      return t('team.error.permissionNotFound')
    case 'TEAM_PERMISSION_APPLY_FAILED':
      return t('team.error.permissionApplyFailed', { error: detail })
    default:
      return null
  }
}
