// Build the document an HTML file preview runs inside the sandboxed iframe.
//
// This is deliberately a FILE preview, not a message protocol: the source of
// truth is the .html file on disk, and the only transformations here are the
// security envelope (CSP + sandbox-friendly guard) and the fragment-to-document
// normalization a srcdoc frame needs. The model's HTML is parsed with DOMParser
// (which neither executes scripts nor loads resources), never interpolated into
// a template literal.

/** CSP for the preview frame. The frame is also sandboxed WITHOUT
 *  allow-same-origin; this policy is the network/resource half of the same
 *  boundary. `script-src 'unsafe-inline'` is intentional: the feature is
 *  "preview this HTML file", and self-contained reports commonly need a little
 *  inline JS. No `unsafe-eval`, no external script origins, no connect-src. */
export const HTML_PREVIEW_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; " +
  "img-src data: blob:; " +
  "font-src data:; " +
  "media-src data: blob:; " +
  "connect-src 'none'; " +
  "form-action 'none'; " +
  "base-uri 'none'; " +
  "frame-src 'none'; " +
  "object-src 'none';"

/** Host-injected link/form guard. It is static trusted text: no model or user
 *  input is interpolated into it. It is best-effort against clicks — a page
 *  script can still assign location itself, and the sandbox (not this script)
 *  is what prevents that navigation from reaching the host. */
const PREVIEW_GUARD_SCRIPT = `
(() => {
  const anchorOf = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target]
    for (const node of path) {
      if (node && node.nodeType === 1 && typeof node.closest === 'function') {
        const anchor = node.closest('a[href]')
        if (anchor) return anchor
      }
    }
    return null
  }
  const blockAnchor = (event) => {
    const anchor = anchorOf(event)
    if (!anchor) return
    const href = anchor.getAttribute('href') || ''
    if (href.startsWith('#')) return
    event.preventDefault()
  }
  document.addEventListener('click', blockAnchor, true)
  document.addEventListener('auxclick', (event) => {
    if (event.button === 1) blockAnchor(event)
  }, true)
  document.addEventListener('submit', (event) => event.preventDefault(), true)
})()
`

function removeUnsafeElements(doc: Document): void {
  for (const base of Array.from(doc.querySelectorAll('base'))) base.remove()
  for (const meta of Array.from(doc.querySelectorAll('meta'))) {
    if ((meta.getAttribute('http-equiv') || '').toLowerCase() === 'refresh') meta.remove()
  }
  for (const link of Array.from(doc.querySelectorAll('link[rel]'))) {
    const rels = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/)
    if (rels.some((rel) => rel === 'dns-prefetch' || rel === 'preconnect' || rel === 'prefetch')) {
      link.remove()
    }
  }
}

/** Normalize an HTML file into a complete document safe for `srcdoc`.
 *
 *  Returns null when the environment cannot parse HTML or the parse throws; the
 *  caller falls back to the source view rather than showing a blank frame. */
export function buildHtmlPreviewDocument(html: string): string | null {
  if (typeof DOMParser === 'undefined') return null
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    removeUnsafeElements(doc)

    const head = doc.head
    const body = doc.body
    if (!head || !body) return null

    const charset = doc.createElement('meta')
    charset.setAttribute('charset', 'utf-8')
    const csp = doc.createElement('meta')
    csp.setAttribute('http-equiv', 'Content-Security-Policy')
    csp.setAttribute('content', HTML_PREVIEW_CSP)
    // Insert at the very front so the policy is live before any page resource
    // appears. Charset first, then CSP; both sit in the first few hundred bytes.
    head.insertBefore(csp, head.firstChild)
    head.insertBefore(charset, head.firstChild)

    const guard = doc.createElement('script')
    guard.textContent = PREVIEW_GUARD_SCRIPT
    body.appendChild(guard)

    return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`
  } catch {
    return null
  }
}