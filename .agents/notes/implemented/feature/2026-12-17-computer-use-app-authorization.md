# Agent Note: Computer Use per-application authorization

Status: implemented

## Problem

The Windows Computer Use plugin could observe, capture, and control any visible
non-elevated window the model named, and launch any executable, without the
user approving which applications the model may operate. The helper performed
mechanical safety checks only (foreground, integrity, desktop lock), so a
prompt-injected model could read or act on any application on the desktop.

The host also had no plugin-facing way to show a blocking approval dialog from
inside a tool call. Generic plugin approval dialogs were added first on the
existing pending-question channel ([plugin approval dialogs](../architecture/2026-12-17-plugin-approval-dialogs.md));
this decision builds application consent on that primitive.

## Decision

Consent is per application identity, independent of the session tool-permission
mode, and lives in the plugin's service half.

- **Identity** (`src/app-identity.ts`): `sha256("windows-exe\0" + canonicalPath)`
  where `canonicalPath` is `realpath` (best effort) + `win32.normalize` +
  lowercase, with display name from the helper's `processName` minus `.exe`.
  Windows and `cua_launch` paths use the same canonicalization, so launching and
  operating the same executable share one identity. A process without a
  readable executable path degrades to `sha256("windows-process\0" + processName)`
  marked weak and never offers persistent choices; a window with neither
  executable path nor process name fails `APP_IDENTITY_UNAVAILABLE`.
- **Window mapping** (`src/computer-use-service.ts`): `listWindows` metadata
  feeds a window-id→identity cache scoped to the helper process; a pid change
  clears that cache and every session's cached window/snapshot/capture target,
  so ids from a respawned helper cannot bind to an old application. A missing
  id triggers a metadata-only refresh. `cua_list_windows` itself is
  unconsented. Observation, capture, activation, input, and launch authorize
  the window's application before the helper request; local argument
  validation (including coordinate shapes, counts, ranges, text length, key
  chords, launch arguments/cwd, and numeric options) runs first so invalid
  calls never prompt.
- **Decisions** (`src/app-permissions.ts`): "Allow for this session" records a
  session grant; "Always allow" records a global always plus a session grant
  (removing the always grant later leaves active sessions alone); "Deny"
  refuses only the current request and is not persisted; "Always deny" stores a
  persistent block, clears every allow, bumps the application's `revoked`
  generation, and aborts in-flight work. Free text, cancellation, malformed
  answers, and "always" tokens when `remember` was not offered all resolve as
  cancelled and never grant. Sessions are keyed by the session id in the tool
  context, so subagents acting in the same session share its decision.
- **Approval card**: the service calls `ctx.dialogs.approve` (tool context)
  with localized (`en`/`zh`) title/detail/warning text, a subject carrying the
  application name, executable path, and optional PNG icon fetched through the
  helper's new `appIcon` method (cached per path; the host falls back to a
  generic glyph when absent or unreadable), and `remember` only when storage
  is persistent and the identity is not weak. The warning describes read and
  capture access, foreground activation, and pointer/keyboard input rather
  than background operation, matching the helper's foreground-only input.
  Launch approvals use launch wording and share the same application grant
  instead of a separate launch-entry grant.
- **Store** (`permissions.v1` in the plugin's shared `global` storage): records
  `{ id, name, executablePath?, weak?, revoked, always, alwaysDeny, sessions }`
  plus a 100-entry audit ring; session entries older than 30 days or beyond
  200 per application are pruned. Every check reads fresh state, so a
  revocation written by the other host is seen at the next check. Storage read
  or write failure degrades to an in-memory session-only store: persistent
  allow/deny flags are cleared from memory, overlapping stale reads cannot
  replace newer in-memory state, and a later session asks again instead of
  inheriting a failed `Always` write. Concurrent requests for the same session
  and application serialize to one prompt; document mutations serialize under
  one lock so concurrent approvals for different applications do not lose
  updates.
- **Live enforcement**: `runLease` checks fresh permission state, including
  the 30-day session expiry, before and after each helper call and cancels the
  helper request through the lease AbortController when the grant is revoked.
  Session revocation and persistent denial—whether written locally or
  observed from the other host on a fresh check—abort matching operations and
  notify the service, which clears cached active window/snapshot/capture state
  for affected sessions; a lease seen invalid at dispatch fails
  `APP_ACCESS_REVOKED` (or `APP_ACCESS_DENIED` after a persistent denial). The
  service exposes `permissionState`, `sessionApps`, `revokeAlways`,
  `clearDenial`, and `revokeSession` to the management surfaces below.
- **Session panel and RPC**: the `computer-use` side panel lists the session's
  authorized applications (`sessionApps` RPC) with a persistent/session badge
  and a per-app revoke action (`revokeSession` RPC); revocation clears the
  cached active target through the same invalidation path. Panel polling also
  renders the active window's application name on activity entries.
- **Settings page and admin commands**: the manifest contributes a
  `permissions` settings page inside Plugin Center. Global commands
  `permissions`, `revoke-always`, and `clear-denied` expose
  `permissionState`, `revokeAlways`, and `clearDenial` to the settings page
  through `host.executeCommand`; the page lists always-allowed applications
  (revoke), always-denied applications (ask again), and the recent decision
  audit newest first, and warns when storage has degraded to memory-only.
  Plugin Center passes the shared `pluginPanels` translation service into
  settings-page mounts so plugin-owned settings copy follows the host locale.
- **Model guidance**: tool descriptions say listing is metadata only, the first
  use of an application asks the user, and `APP_ACCESS_DENIED` means stop and
  do not bypass. Errors use `APP_ACCESS_DENIED`, `APP_ACCESS_REVOKED`,
  `APP_ACCESS_CANCELLED`, `APP_APPROVAL_UNAVAILABLE`, and
  `APP_IDENTITY_UNAVAILABLE`; activity entries carry the active window's
  application name.
- **Manifest**: `crw-plugin.json` bumps to 0.3.0, requires plugin API 2.5, and
  declares `storage` and `ui.dialogs` alongside `process.execute`, plus the
  `permissions` settings page and global management commands.
- The helper gains the read-only `appIcon` method (32 px associated-icon PNG
  data URL, ≤64 KiB, null on failure); everything else stays mechanical.

## Alternatives considered

**Approval through the plugin's side panel only.** No host change was needed,
but the panel may be closed, has no blocking dialog, pending badge, or desktop
notification, and the waiting tool call could hang unseen. The host approval
dialog puts the decision in the conversation where the user is looking.

**Reuse the tool-permission dialog.** Tool permissions follow the session
permission mode (bypass auto-allows, `dontAsk` auto-denies, `auto` runs a
classifier) and persist tool-level rules. Application consent must hold under
every mode and be scoped to the application, so it uses the bypass-immune
pending-question channel instead.

**Per-window consent.** Re-approving every dialog and popup window would be
noisy and would still leak sibling windows; per-application consent covers the
application the user actually has in mind, and windows are just its surfaces.

**AUMID / attribute-based identity grouping.** Matching versions and copies of
an application by AUMID attributes (as DSH does) handles updates that move the
executable path, but needs extra native metadata and a connected-component
matcher. v1 uses canonical path identity; the store schema can add attributes
later without changing decisions. The trade-off is that an updated or copied
executable is a new application and asks again.

**Host-owned consent store.** Keeping decisions in the host core would couple
the host to computer-use identities and icons. The plugin owns its policy in
shared plugin storage; the host only renders the generic approval dialog and
enforces the manifest grants (`storage`, `ui.dialogs`).

## Consequences

The model can no longer observe, capture, act on, or launch an application
until the user approves that application for the session (or persistently), and
persistent denials and session revocations stop in-flight helper work. The
costs are path-based identity (application updates and copied executables ask
again; weak process-only identities cannot be remembered), session decisions
that expire after 30 days, last-writer behaviour for simultaneous grant edits
from both hosts on the shared document, and no per-window granularity. Input
already delivered to the desktop cannot be undone. Grant management lives in
the session panel (session revoke) and the Plugin Center permissions page
(persistent grants, ask-again, and the 100-entry recent-decisions ring);
revoking an always grant intentionally leaves already-active sessions alone,
and there is no separate audit export beyond that ring.

## Related

- [plugin approval dialogs](../architecture/2026-12-17-plugin-approval-dialogs.md)
- [Windows CUA helper process](../architecture/2026-12-16-windows-cua-helper.md)