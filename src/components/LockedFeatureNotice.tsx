// Locked-feature notice for capability-gated settings surfaces. A surface the
// provider does not support is SHOWN but disabled, and this note explains why.
// Text only, deliberately no button: no install can unlock a capability the
// only provider lacks. Placement spacing comes from the consuming sheet's
// `.settings-group > .locked-feature-notice` rule, not a prop.

import { useT } from '../i18n/useT'

export function LockedFeatureNotice() {
  const t = useT('settingsPanel')
  return (
    <div role="note" className="locked-feature-notice">
      {t('panel.locked.native')}
    </div>
  )
}
