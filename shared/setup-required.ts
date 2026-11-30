// The setup-required wire contract (Phase 3c) — ONE definition shared by the
// server (the 412 refusal + the scheduled-send deferral classifier) and the
// client (the error mapping). A rewording or status change lands here once.

/** The HTTP status of the setup-required refusal. */
export const SETUP_REQUIRED_STATUS = 412

/** The message prefix that distinguishes the refusal (the client matches it
 *  case-insensitively; the server's message starts with it). */
export const SETUP_REQUIRED_PREFIX = 'setup-required'

/** True when an error message is the setup-required refusal. */
export function isSetupRequiredMessage(message: string): boolean {
  return message.toLowerCase().includes(SETUP_REQUIRED_PREFIX)
}
