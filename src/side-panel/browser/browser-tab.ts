// Browser-tab identity helpers: the address factory for a new tab and the
// new-tab shortcut combo.

import { browserResource } from '../../../shared/resource-address'
import { randomId } from '../../utils/uuid'

/** Open a new browser tab in the focused session's side panel. `mod+alt+n`
 *  sidesteps the browser-reserved Ctrl+T on the web host and joins the
 *  `mod+alt` side-panel family (reopen-closed is `mod+alt+t`). */
export const NEW_BROWSER_TAB_COMBO = 'mod+alt+n'

/** A fresh browser-tab address: random uid, so every call opens another tab. */
export function newBrowserTabAddress(sessionId: string): string {
  return browserResource(sessionId, randomId())
}
