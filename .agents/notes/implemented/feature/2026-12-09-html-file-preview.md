# Agent Note: HTML file preview is a sandboxed file mode, not a message protocol

Status: implemented

## Problem

Agents already write `.html` files for visual reports, dashboards and explainers,
but the file preview rendered them as source and the only in-app alternative was
the system-browser action (`Open in system browser`). That leaves the app for the
one artifact class that most benefits from staying inside it.

The tempting fix is a KiroCrew-style private message tag (`<mcwidget>`) plus
automatic artifact registration. That would add a second model-facing protocol,
a second parser on each side, a slug identity contract, and a storage/versioning
system — all for a file that already has a path, a name and a place on disk.

## Decision

HTML preview is a **file preview mode**, not a message protocol and not an
artifact store.

> **Mechanism update (2026-12-21):** workspace-file previews now run on a
> grant-scoped directory origin ([the preview-origin note](2026-12-21-html-preview-origin.md));
> the srcdoc/DOMParser path described below survives for **upload-sourced
> HTML only** (bare display names with no filesystem path to grant).

- `FilePreviewBody` detects `.html` / `.htm` from the read `path` (never the
  display title) and branches to `HtmlFilePreview`.
- `html-preview-document.ts` builds the frame document with `DOMParser`
  (parse-only: no script execution, no resource loads). It injects a UTF-8
  charset and a strict CSP at the start of `<head>`, removes `<base>`,
  `<meta http-equiv="refresh">` and speculative-link hints, and appends a static
  host guard that cancels non-hash anchor clicks, middle-clicks and form submits.
  Any parse failure returns `null`; the UI falls back to source.
  *(Now the upload-path renderer only; workspace files are served by the
  preview origin instead.)*
- `HtmlFilePreview` renders the document in an iframe with
  `sandbox="allow-scripts"` and `referrerPolicy="no-referrer"`. The preview bar
  offers `View source`, `Reload`, `Expand`, and `Open in system browser` — the
  browser action moved here from the tab bar into the bar's trailing group
  beside the open-with trigger (absolute-path + local-capability gated; its
  in-flight pending set is module-level per path so switching tabs does not
  re-enable a launch still in flight). Source mode uses the existing
  `NumberedCode` and the existing `#L` line-target rules.
- `Reload` goes through the resource registry's existing refresh
  (`FileResourceBody` passes `registry.refresh(address)`); the expanded view is
  the existing `Overlay` (`variant="modal"`), so portal, focus trap, Escape and
  focus restoration are not reimplemented.
- The read cap is `HTML_PREVIEW_MAX_BYTES` (2 MiB), requested through the
  existing `/sessions/:id/read-file` route. A truncated read is never rendered
  as a partial iframe.
- No new WS frame, REST route, persisted format, message tag, slug algorithm or
  theme-variable contract was added.

## Security model

The iframe is an opaque-origin sandbox: no `allow-same-origin`, so page script
cannot reach the host DOM, cookies, storage or the app's message handling. The
document CSP is `default-src 'none'` with only inline script/style, `data:` /
`blob:` images and fonts, and `media-src data: blob:`; `connect-src`, external
script/style origins, `form-action`, `base-uri`, nested frames and objects are
all refused. The host guard is best-effort against clicks; a page script can
still navigate its own frame, which the sandbox keeps away from the host and
`Reload` recovers. Reads keep the session Read-permission gate. HTML is never
written to disk by the preview and never sent anywhere.

## Alternatives considered

- **A custom `<mcwidget>`-style tag + automatic artifact registration.** Rejected:
  it introduces a private model-facing protocol, twin parsers, a content-hash slug
  contract and a storage/versioning system. The `.html` file already is the
  identity and the source of truth.
- **A server route that serves the file (or its directory) as a real URL.** This
  would allow relative assets, but requires a confined static route, content-type
  handling, cookie/origin policy and a frame-ancestors exception. Deferred; v1
  stays self-contained and keeps `Open in system browser` as the full-fidelity
  escape hatch. *(Superseded 2026-12-21: shipped as the grant-scoped preview
  origin — see [the preview-origin note](2026-12-21-html-preview-origin.md).)*
- **An inline iframe in the chat transcript.** Rejected for this change: it puts
  an expensive frame inside every virtualized message row and re-opens the
  streaming/scroll questions `<mcwidget>` carries. The existing file card, file
  link, `@mention` card and Files page already open the resource pane.
- **MCP Apps / A2UI for generated UI.** The standard paths remain the right choice
  for interactive, tool-calling apps; they need a server, a `ui://` resource and a
  bridge. A one-off report file does not.
- **Widening the shared `ResourceModal` for HTML.** Rejected: a shared layout change
  for one file kind, with its own regression surface; `Expand` provides the wide
  view without touching every other preview.

## Consequences

Bought: agents can write a normal self-contained `.html` file and the user can
read it in the app, switch to source, reload it after an edit and expand it
full-screen. The change reuses the existing resource address, read route, tab
store, permission gate and `NumberedCode` path; there is no new protocol to
maintain.

Knowingly given up: no relative assets, CDN scripts, external images/fonts or
remote styles; non-hash links and forms are blocked (the system-browser action is
the escape hatch); a dormant session cannot preview (same as every file preview);
expanding remounts the iframe once; unpinned reports have no artifact/version/
comment history; and the file must be inside the session's readable roots.

## Testing

- `src/components/file-preview/html-preview-document.test.ts`: fragment wrapping,
  CSP placement/content, base/refresh/prefetch removal, guard presence, empty
  input.
- `src/components/file-preview/FilePreviewBody.test.tsx`: preview by default,
  sandbox attribute, source/preview toggle, `#L` source target, truncation/base64
  fallback, empty state, reload callback.
- `src/resources/providers/file.test.ts`: HTML request carries the 2 MiB cap and
  no base64 encoding, for `.html` / `.htm` / uppercase extensions.
- `src/resources/ResourceModal.test.tsx`: HTML browser-action behavior — launch
  POST, extension cases, tab switching, per-path pending across tab switches,
  capability gating and failure toast — now exercised through the preview bar
  button; `FilePreviewBody.test.tsx` pins the button's placement beside the
  open-with trigger and its omission for upload filenames.
- `tests/browser/html-preview.spec.ts`: real App fixture — inline script runs,
  parent access is blocked, external resources make no successful request, the
  external link does not navigate, source toggle and full-screen Escape.

## Related

- [File preview polish](2026-11-24-preview-polish.md) owns the source view,
  `#L` navigation and the line-target behavior this branch reuses.
- [Client architecture](../../../docs/client.md) records the file-preview
  surface and the HTML branch in its map.