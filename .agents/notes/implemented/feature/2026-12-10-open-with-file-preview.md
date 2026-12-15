# Agent Note: Open with — the file preview hands unsupported formats to the OS

Status: implemented

## Problem

The file preview's decision tree only knew text and a few media kinds. Opening
a built artifact such as an `.exe` (a desktop installer) sent a utf-8 read to
the native reader, which threw `NativeFileEncodingError("file contains NUL
bytes")`; the resource provider turned that into a `file/read-failed` frame and
the pane showed the raw string "read file failed: file contains NUL bytes" —
a dead end with no way to act on the file. The user asked for an open-ended
dropdown in the preview so unsupported formats stay handleable, and chose the
"Open with (applications)" direction over an in-app viewer switcher.

## Decision

### A binary read is an outcome, not a failure

`FileReadResult` gained `binary?: true`. The native session catches
`NativeFileEncodingError` from its own host `readFile` (utf-8 requests only;
base64 reads never decode) and returns `{ available: true, binary: true }`.
The client's decision tree renders a "binary file, no text preview" notice
with no contents block. The manager does not seed the CLI's read-state cache
from a binary result — no text was read, and seeding would let a later Edit
proceed from bytes the model never saw. `coerceReadFileOutput` carries the flag
over the wire.

The model-facing `Read` tool is untouched: it still reports "file contains NUL
bytes" as a tool input error, because that call really did ask for text lines.

### `open-path` grows file semantics

`OPEN_PATH_TARGETS` gained `default` (open a file in its OS default
application). Existing targets were already capable of files at the process
level; the route's directory-only validation was the blocker. A shared
`OPEN_PATH_TARGET_SCOPE` table (`any` / `file` / `directory` / `html-file`)
now drives BOTH the POST validation and the client menu, so a target can never
be offered where the route would refuse it. Brand editors (`vscode`, `cursor`,
`kiro`, `zed`) accept a file or a directory; terminals (`terminal`, `iterm2`,
`windowsterminal`) stay directory-only; `browser` stays HTML-only.

Reveal semantics for `finder` on a file are per platform: `open -R` on macOS,
`explorer /select,"<path>"` on Windows (NEVER `explorer <file>`, which would
launch it), and `xdg-open <parent dir>` on Linux (no portable "select this
file" verb). The Windows form needs `windowsVerbatimArguments`: libuv's default
whole-argument quoting produces one quoted `/select,C:\…` token Explorer does
not parse, and the feature's filenames contain spaces. Explorer's command-line
parser also only understands backslashes: a `/`-separated path (the form
resource addresses normalize to) is ignored and opens a default folder instead
of revealing, so the win32 `finder` branch runs `path.win32.normalize` on the
path (file and directory forms, UNC included) before building the explorer
argv. The Windows `rundll32 url.dll,FileProtocolHandler <file URL>` route —
already used by the `browser` target — is the fixed-argv default-app launcher
for `default`; the request settles at the 1.5 s detached watch, so an immediate
non-zero exit (no OS handler) fails while a launcher still handing off is never
killed.

### The menu is data-driven

`FilePreviewBody` renders `OpenWithMenu` once for both preview hosts
(side-panel dock and narrow `ResourceModal`) in the preview content area's top
row; the tab bars carry no open-with trigger. The placement follows each
branch's top row: notice rows (binary / unavailable / read error / over-cap)
put the trigger at the right edge of the hint; the code-block bar's action
group, the Markdown toolbar, and the HTML preview bar embed it; image and PDF
previews get a dedicated right-aligned row. The trigger renders only for an
absolute filesystem path — upload tabs pass a bare display filename as `path`
for format detection and `/open-path` refuses relative paths — and a refetch
error with retained content mounts it once, on the error row. It lists default app and reveal,
then the brand editors reported installed by `GET /open-path/apps`, filtered
through the same scope table, and ends with a client-side Copy path row. Adding
a brand editor is three declarations — a target id, a catalog row, a
scope/label row — with no menu changes; a new GENERIC (non-app) row is a
deliberate menu edit. The launch rows are gated on the existing per-request
loopback capability probe: a remote browser keeps only Copy path, which is
client-side.

## Alternatives considered

- **A viewer-mode dropdown (Auto / Text / Hex / Markdown / HTML).** Offered as
  the other reading of "open-ended dropdown"; the user chose open-with. A hex
  fallback would also need a second byte path (the current read refuses binary
  text), so it was not folded in speculatively.
- **Detect binary formats by extension on the client and skip the read.**
  Rejected: extension lists drift, and the server already reads the bytes —
  content is the honest signal (the same content-first rule as media sniffing).
- **Surface the raw error and let the user cope.** Rejected: it is a dead end
  with no action, and the error text is an implementation detail.
- **Client-side download of the cwd file.** Rejected: the bytes are already on
  the user's machine; handing the file to its native application is the
  meaningful action, and no download route for cwd files exists.
- **Launch through a shell (`start` / `cmd /c`).** Rejected: the route's
  fixed-argv rule. `rundll32` + a file URL is the no-shell ShellExecute path.
- **Let `finder` keep rejecting files.** Rejected: reveal-in-file-manager is
  the least surprising action for a file the preview cannot render, and
  `open -R` already had exactly that semantic on macOS.

## Consequences

- Opening an executable from the preview RUNS it. That is the point of the
  default-app target (a freshly built installer), and it is a local,
  user-initiated action behind the loopback + Host gate — the same trust level
  as the existing open-in-terminal action. It is still an execution surface a
  future hardening pass may want an explicit confirmation for.
- Linux "reveal" opens the containing directory, not a selected row.
- A binary preview no longer errors, so the pane has no retry affordance for
  it; the open-with menu on the notice row is the action surface.
- `native-session.readFile` now returns a result where it previously threw for
  binary bytes. Any future host consumer must check `binary` before assuming
  `contents` exists.
- `POST /open-path` accepts files for `finder` and the editors, and a
  directory for `default` is refused. Terminal targets are unchanged.

## Testing

- `shared/read-file.test.ts`: binary coercion (available + flag, malformed
  dropped).
- `server/providers/native/native-session-read-file.test.ts`: NUL and invalid
  UTF-8 both return the binary outcome; an unrelated read error still throws.
- `server/providers/native/e2e-read-file.test.ts`: the manager path returns
  the binary outcome, and a base64 request still returns bytes.
- `server/session-manager.test.ts`: no read-state seed for a binary result.
- `server/routes/open-path.test.ts`: file reveal on darwin/win32/linux
  (`/select,"…"` + verbatim argv pinned with a spaced filename), forward-slash
  file/directory/UNC paths normalized to backslashes for Explorer, the default
  target on darwin + win32, a non-zero default-app exit surfaced as a 500,
  directory refusal for `default`, file open in a brand editor, and
  directory-only targets still refusing files.
- `src/components/file-preview/FilePreviewBody.test.tsx`: the binary notice
  replaces the code view and is not the unavailable hint; the open-with
  trigger's placement in the notice row / code bar / Markdown toolbar / HTML
  bar / image-PDF top row (and its absence while reading).
- `src/components/file-preview/NumberedCode.test.tsx`: the trailing bar action
  renders after Copy in the numbered bar and in the over-cap fallback.
- `src/components/file-preview/OpenWithMenu.test.tsx`: remote = copy-only
  (no `/apps` probe), file-scope filtering (terminals absent), default/reveal
  POSTs, copy-path (no POST), failure toast.

## Related

- [Native media reads](2026-11-28-native-media-reads.md) — the content-first
  media dispatch this binary outcome extends to the "not media, not text" case.
- [PDF preview](2026-11-24-pdf-preview.md) — the first escape from the code
  branch for a non-text format; its "never dump mojibake" rule carries over.