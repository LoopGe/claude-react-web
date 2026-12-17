// Address parsing for the side-panel browser's HTTP(S) allowlist (ported
// from DSH's `url.ts`). Everything the user types — address bar or a future
// open-tab param — goes through here before any navigation.

/** Maximum accepted address length; this bounds persisted navigation state. */
export const MAX_BROWSER_URL_LENGTH = 16 * 1024

/** A normalized browser navigation target. */
export type BrowserTarget =
  | { readonly kind: 'https'; readonly url: string; readonly title: string }
  | { readonly kind: 'http'; readonly url: string; readonly title: string }

/** Why an address was refused before navigation. */
export type BrowserAddressFailure =
  | 'empty'
  | 'invalid'
  | 'protocol'
  | 'credentials'
  | 'application-origin'

/** Result of parsing an address-bar value. */
export type BrowserAddressResult =
  | { readonly ok: true; readonly target: BrowserTarget }
  | { readonly ok: false; readonly reason: BrowserAddressFailure }

/** An explicit scheme (`foo:`), distinguished from a host:port (`foo:8080`)
 *  so `localhost:3000` stays a host and `javascript:x` stays a scheme. */
const EXPLICIT_SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:(?!\d+(?:[/?#]|$))/u

/** Parse one address-bar value into the fixed protocol allowlist.
 *  `applicationOrigin` (the web host's own origin) is blocked: a framed copy
 *  of the app could drive the real one through same-origin access. */
export function parseBrowserAddress(
  input: string,
  applicationOrigin?: string,
): BrowserAddressResult {
  const trimmed = input.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  if (trimmed.length > MAX_BROWSER_URL_LENGTH) return { ok: false, reason: 'invalid' }
  const explicitScheme = EXPLICIT_SCHEME_RE.test(trimmed)
  const candidate = explicitScheme ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' }
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    // The application origin is the host's own (`window.location.origin`) —
    // always parseable; an unparseable one is a caller bug and throws.
    if (applicationOrigin !== undefined && applicationOrigin !== 'null') {
      if (url.origin === new URL(applicationOrigin).origin) {
        return { ok: false, reason: 'application-origin' }
      }
    }
    return {
      ok: true,
      target: {
        kind: url.protocol === 'https:' ? 'https' : 'http',
        url: url.href,
        title: url.hostname,
      },
    }
  }
  return { ok: false, reason: 'protocol' }
}
