// Embedded-terminal capability probe. The native PTY addon is optional: a host
// where its prebuild is absent (or fails to load) simply has no terminal, so
// every later terminal task gates on this one cached result instead of
// re-probing.
import { createLogger } from './log.js'
import { nativePty } from './pty-native.js'

const log = createLogger('terminal')

export interface TerminalCapability {
  supported: boolean
  /** Short human-readable failure cause when unsupported. */
  reason?: string
}

let cached: TerminalCapability | undefined

/** Probe the native PTY addon once and cache the result for the process lifetime. */
export function terminalCapability(): TerminalCapability {
  if (cached) return cached
  if (nativePty) {
    cached = { supported: true }
    return cached
  }
  const reason = 'native PTY addon unavailable'
  log.warn(`${reason}; embedded terminal disabled`)
  cached = { supported: false, reason }
  return cached
}
