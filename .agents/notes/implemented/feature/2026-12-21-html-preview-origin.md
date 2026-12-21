# Agent Note: HTML preview serves a grant-scoped directory origin

Status: implemented

## Problem

The srcdoc HTML preview could only run INLINE scripts and styles: its CSP is
`default-src 'none'` with inline allowances, and an opaque-origin sandbox cannot
fetch relative subresources anyway. Real prototypes are multi-file — a mockup
linking `mock.css` / `mock-data.js` from the same directory rendered completely
unstyled, and the 2026-12-09 note explicitly deferred the fix ("a server route
that serves the file (or its directory) as a real URL").

opencode's `oc-preview://` scheme showed the shape of the answer without its
CEF weight: don't pack or inline — serve the file's DIRECTORY as an isolated,
CSP-confined origin and let relative resources load naturally.

## Decision

HTML file previews now run on a **grant-scoped preview origin**, with the
srcdoc sandbox kept only for upload-sourced HTML (a bare display name has no
filesystem path to grant).

- `server/routes/preview-grants.ts`: `POST /api/preview-grants {path, origin}`
  (JSON-only via `safeJsonValue`, so cross-site form posts cannot forge a
  grant) mints a process-memory grant — `root: dirname(path)` canonicalized
  with `resolve()` (win32 `dirname` keeps forward slashes while `resolve` emits
  backslashes; a mixed-separator root made every containment check fail), the
  document basename, and the client origin string built by hand
  (`protocol//host`; `URL.origin` serializes `crw://app` as the string
  `'null'`). Grants are sliding-TTL (30 min idle) and true-LRU (64 max).
- `GET /api/preview/:grantId/<relpath>` serves files under the grant root:
  lexical confinement (`resolveGrantPath` — exactly one guarded decode of the
  raw URL remainder; backslashes, NULs, absolutes and `..` escapes rejected),
  physical confinement on top (`realpath` must still resolve under the grant
  root's realpath, so a symlink/junction planted inside the directory cannot
  serve outside content), a static-site MIME table (deliberately NOT the
  uploads map, whose octet-stream posture is for user-supplied downloads),
  a 32 MiB per-file serve cap (413), `no-store` + `nosniff`, and the CSP below.
  The remainder is extracted from the raw URL pathname
  because this Hono version leaves the unnamed wildcard param null; the
  pathname keeps `%2F` intact (it reaches the confinement check) while the
  URL parser collapses `%2e%2e` before routing (an unknown grant id results).
- The CSP pins every capability to the grant's own path prefix (a trailing
  `/` makes it a prefix match): `default-src 'none'`; `script/style` inline +
  the prefix; `img/font/media` the prefix + `data: blob:`; `connect-src` the
  prefix; `form-action`/`base-uri` `'none'`. The origin string comes from the
  client (`window.location.origin`, adopted verbatim after shape validation) —
  on the desktop host it is `crw://app`, where `'self'` in an opaque-origin
  CSP would match nothing, so an explicit source is required either way.
- HTML documents get `<base>` and meta-refresh stripped (regex, like the old
  DOMParser pass) and a server-injected guard: links resolving INSIDE the
  grant stay clickable (a prototype's page-to-page nav works), everything else
  is prevented, and form submits are blocked twice (CSP + guard). The guard
  is injected right after the `<head …>` opening tag, matched with a
  quote-aware scanner — a naive `[^>]*` match would end at a `>` inside a
  quoted attribute, injecting the guard inertly inside the attribute while
  smuggled markup survived.
- `server/app.ts`'s global `X-Frame-Options: DENY` became `SAMEORIGIN` for
  `/api/preview/` only — the documents exist to be framed by the app itself.
- The client (`HtmlFilePreview`) mints on mount and on retry; failure shows an
  error state with a re-mint button (no srcdoc fallback for files). The
  iframe stays `sandbox="allow-scripts"` without `allow-same-origin`: an
  opaque origin rides no-cors subresource loads (that is why relative CSS/JS
  just work) and can never touch the app origin's DOM, storage or token.
  Auth is the ordinary httpOnly `crw_token` cookie — the iframe's requests
  carry it automatically, no per-route handling.

Verified in a real browser: a multi-file mockup renders fully styled, its
in-grant navigation works, external fetch/images are blocked by the CSP, and
external link clicks are stopped by the guard.

## Alternatives considered

- **Client-side dependency packing (DSH's `packHtml`)**: collect finite
  relative `.js`/`.css`, rewrite to in-sandbox blob URLs. Proportionate but
  partial: images, fonts and relative `fetch` stay broken, and CSS `url()`/
  `@import` need a second traversal. The origin approach serves everything at
  once for a comparable diff.
- **opencode's full design (CEF engine + `oc-preview://` scheme)**: the scheme
  insight is what we took; the embedded Chromium engine is not needed — our
  iframe + CSP + app-origin route gets the same confinement.
- **Widen the CSP to the app origin** (same-origin sandboxed iframe): rejected
  — the page would reach the app's DOM/storage/API as the user's session.
- **Serving a per-file blob URL built client-side** (srcdoc + rewritten
  inline assets at the string level): works for CSS but turns every script
  asset into an escaping problem and still cannot serve images or fetch.

## Consequences

- Prototypes with sibling css/js/images/relative fetch preview correctly;
  page-to-page links inside the directory work. `<base>` tags and CDN
  references are still dead (by design — the CSP cannot follow them);
  `Open in system browser` remains the full-fidelity escape hatch.
- Upload-sourced HTML keeps the srcdoc path (`html-preview-document.ts`
  survives for exactly that case); the 2026-12-09 note's mechanism section
  now describes the upload path only.
- Grants are ephemeral by design (sliding 30-min TTL, LRU 64, process
  memory): a long-lived tab re-mints on its next full reload, and the retry
  button covers an expired grant mid-session.
- The route adds a second CSP in the app; its sources are derived from
  client-supplied origin strings, which only the app's own renderer can mint
  (JSON-only POST + the ordinary auth gate above it).

## Related

- [HTML file preview is a sandboxed file mode](2026-12-09-html-file-preview.md)
  owns the mode-vs-protocol decision this note builds on; its "server route"
  deferred alternative is what shipped here.
- [Browser tab](2026-12-17-side-panel-browser-tab.md) is the other place the
  app frames untrusted content; its carrier model and this preview origin
  share the opaque-origin sandbox posture.
