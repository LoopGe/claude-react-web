// Shared external-navigation URL policy for the desktop host.
//
// The main window's window-open / will-navigate policy and the side-panel
// browser guest navigation gate must agree: both admit http(s) only and
// refuse embedded credentials (a phishing vector).

/** Normalize an http(s) URL without embedded credentials; null otherwise. */
export function externalHttpUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null
  const parsed = new URL(raw)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  return parsed.toString()
}
