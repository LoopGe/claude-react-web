# Agent Note: Plugin approval dialogs on the pending-question channel

Status: implemented

## Problem

A plugin tool provider could return text or images but could not ask the user a
blocking question or approval from inside a tool call. Computer-use per-app
authorization needs exactly that: before the model observes or operates an
application, the user must approve the application in a chat-level card, with
session, persistent, and deny choices, independent of the session tool
permission mode. A plugin panel alone cannot provide that: it may be closed,
has no pending badge or desktop notification, cannot block the tool call, and
its result is not a host-rendered dialog.

The host already has a complete interactive-question pipeline (`AskUserQuestion`
→ `PermissionBroker` pending map → websocket broadcast → `QuestionDialog`
overlay + REST answer route), plus a declared but previously unused
`ui.dialogs` manifest permission. The gap was the plugin-facing bridge and a
generic approval presentation.

## Decision

Plugin API 2.5 adds `dialogs.approve` to both plugin contexts (service:
`ctx.dialogs.approve(sessionId, request, api?)`; tool handler:
`ctx.dialogs.approve(request, api?)`, bound to the calling session and abort
signal), gated by the existing `ui.dialogs` manifest permission. The host API
version follows in `shared/app-plugins/manifest.ts`; the published SDK keeps
its self-contained copy of the request/result shapes.

A request is `{ title, detail?, warning?, subject?, remember? }` with
`LocalizedText` strings (`subject` carries `{ name, detail?, icon? }`, the
optional icon being a bounded `data:image/...;base64,...` URL); the result is
`{ outcome: 'approved' | 'denied', remember } | { outcome: 'cancelled' } |
{ outcome: 'unavailable', reason }`. The plugin owns what a decision grants
and how it persists; the host validates the request shape at the boundary and
renders localized standard actions (allow for this session / always allow /
deny / always deny).

The host parks the request on the existing question pending channel instead of
adding a new pending kind or route:

- `PermissionBroker.requestApproval` creates a `kind: 'question'` snapshot with
  `origin: 'plugin'`, `approval` metadata, `questions: []`, and
  `toolName: 'plugin:<pluginId>'`. It shares the pending lifecycle: per-session
  and global broadcasts, `SessionInfo.pendingPermissionCount`, desktop
  notifications, composer gating, `denyAll`, and abort-signal cleanup. An
  already-aborted signal resolves `cancelled` without parking anything.
- The existing `answer-question` route carries stable, locale-independent
  tokens (`allow-session`, `allow-always`, `deny`, `deny-always`). Unknown,
  multiple, skipped or free-text answers resolve `cancelled`; `always` tokens
  are rejected as `cancelled` when the request did not offer `remember`.
  `clarify-question` also resolves `cancelled` — free text never grants.
  `decide` still rejects question pendings.
- `SessionManager.requestPluginApproval` normalizes the plugin-supplied request
  and returns `unavailable` when the session is absent or terminated, instead
  of parking a pending no client can answer. Host services bind `sessionId`,
  `toolCallId` (recorded as the snapshot's `toolUseID`) and combine the
  caller's signal with the tool call signal.
- The client `QuestionDialog` renders the approval variant when
  `request.approval` is present: the localized title, subject row (optional
  raster icon with a generic glyph fallback, name and detail), supporting copy
  and warning callout, with host-localized action buttons and a shield/warning
  icon treatment. It
  does not render question options, free text, clarification or skip-all, and
  it hides Minimize because a plugin question has no AskUserQuestion tool card
  to reopen it from. Existing tool-question behavior is unchanged; the
  question snapshot's `toolName` widens from the `'AskUserQuestion'` literal to
  `string`.

The first consumer is the Windows computer-use plugin's per-app consent flow
(`local-plugins/computer-use`), which wraps this generic primitive.

## Alternatives considered

**Approve through the plugin's session panel only.** This needs no host change,
but the panel can be closed, has no blocking dialog, pending badge or desktop
notification, and the waiting tool call could hang unseen. It also cannot show
the approval in the conversation where the user is looking.

**Reuse the tool-permission dialog.** Tool permissions are tied to the session
permission mode (bypass auto-allows, `dontAsk` auto-denies, `auto` runs a
classifier) and "always" rules are tool-level. Application consent must be
independent of permission mode and scoped to the application, not the tool, so
it belongs on the interactive-question channel the way `AskUserQuestion` is
bypass-immune.

**Add a new pending kind and answer route for approvals.** That duplicates
subscriptions, pending counts, notifications, composer gating, teardown, and
client channel state. Optional `approval` metadata on the existing question
snapshot keeps one lifecycle and leaves tool-question snapshots byte-for-byte
unchanged apart from the widened `toolName` type.

**Let the plugin client bundle render the approval card into the host dialog.**
That couples a blocking host surface to arbitrary plugin UI code for little
gain over a generic host-rendered approval card, and widens the trust surface.

## Consequences

Plugins gain a reusable blocking approval surface with localized host chrome,
and the computer-use plugin can gate application access without CUA-specific
code in the host. The costs are a new pending shape on the question channel, a
new `ui.dialogs` enforcement point (plugins must declare the grant; updates
adding it require re-consent), and the rule that plugin questions cannot be
minimized — there is no inline transcript card to restore them from. Free text
is deliberately not accepted as an approval, and the host never decides the
semantics or persistence of an approval; the calling plugin does.