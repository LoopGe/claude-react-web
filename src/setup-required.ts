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

/** The user-facing line shown beside the gate (the raw server sentence is
 *  internal; this is the actionable wording). */
export const SETUP_REQUIRED_MESSAGE = 'An API key is required to run this session. Configure one to continue.'

/** Map an error message to the setup display line — notifying the gate — or
 *  null when it is not the setup refusal. One shared mapper keeps the catch
 *  sites a single line instead of duplicated branches. */
export function setupRequiredDisplay(message: string): string | null {
  if (!isSetupRequiredMessage(message)) return null
  notifySetupRequired()
  return SETUP_REQUIRED_MESSAGE
}
