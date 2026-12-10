// Phase 3c setup-required client signal. The wire contract lives in
// shared/setup-required.ts (one definition for server + client); this module
// adds the browser-only signal: any catch site that meets the refusal calls
// setupRequiredDisplay (or notifySetupRequired), dispatching one window event
// App listens for to re-fetch config and flip the app gate to SetupPage.
// Reads stay on disk; configuring a key restores the session.

import { isSetupRequiredMessage } from '../shared/setup-required'

export const SETUP_REQUIRED_EVENT = 'crw:setup-required'

export function isSetupRequiredError(message: string): boolean {
  return isSetupRequiredMessage(message)
}

/** Tell the app gate the active credential is missing. */
export function notifySetupRequired(): void {
  window.dispatchEvent(new CustomEvent(SETUP_REQUIRED_EVENT))
}

/** Map an error message to the setup refusal — notifying the gate — or null
 *  when it is not the setup refusal. The sentence stays internal: the error
 *  bar and the stream projection recognize it via isSetupRequiredError and
 *  render the localized line. One shared mapper keeps the catch sites a
 *  single line instead of duplicated branches. */
export function setupRequiredDisplay(message: string): string | null {
  if (!isSetupRequiredMessage(message)) return null
  notifySetupRequired()
  return message
}
