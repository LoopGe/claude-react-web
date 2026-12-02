// Availability probe for native adoption. The transcript importer plugin owns
// CLI parsing; the host only needs to know whether the native provider has a
// credential for this session's profile before it asks the registry to adopt.

import { config as defaultConfig, effectiveProfileFor } from '../config.js'

/** A legacy config without profiles stores the token at the top level, so
 *  `effectiveProfileFor` alone would falsely refuse every legacy session. */
function nativeHasCredential(profileId: string | undefined): boolean {
  if (defaultConfig.profiles.length === 0) return !!defaultConfig.authToken
  return !!effectiveProfileFor(profileId).authToken
}

/** Host policy probe: adopting a transcript is only useful when the native
 *  provider has a credential for this session's profile. */
export function canAdoptToNative(profileId: string | undefined): boolean {
  return nativeHasCredential(profileId)
}
