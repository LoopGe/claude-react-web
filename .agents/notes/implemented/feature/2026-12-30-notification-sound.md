# Agent Note: Notification sound — synthesized WebAudio chimes on the toast and desktop paths

Status: implemented

## Problem

Every notification surface was silent by design: the turn-complete desktop
notification and quiet CLI notifications passed `silent: true` (to avoid sound
spam when several sessions finish back-to-back), and the in-app toast path
never produced any audio at all. A user who had Alt-Tabbed away, or who was in
the app but looking at another session, could miss a finished turn or a
blocking permission/question request with no audible cue. The repository had
no audio assets — the only sound in the app was the easter egg game's
WebAudio-synthesized beep/crash.

## Decision

A synthesized WebAudio chime plays alongside the toast and desktop
notification surfaces, gated by a host-local preference toggled next to the
bell.

- **Sound module** (`src/utils/notification-sound.ts`): one module-singleton
  `AudioContext` and two oscillator-envelope chimes — `turn-complete` (a
  gentle rising two-note E5 → A5) and `attention` (a more insistent double A5
  ping). Each kind has its own 350 ms throttle: a burst of completions
  collapses into one chime, while an attention request is never swallowed by a
  completion that chimed a moment earlier. `installNotificationAudioUnlock()`
  wires capture-phase `pointerdown` / `keydown` listeners that create/resume
  the context on the first user gesture (browser autoplay policy); Electron's
  relaxed autoplay policy lets its first play create a running context on its
  own. A play attempted while the context is still suspended drops the chime
  (and kicks off `resume()` for next time) instead of queueing notes against
  the frozen context clock, where they would all fire stale on the next
  gesture. Without an `AudioContext` (tests, unsupported environments) every
  function is a no-op.
- **Hook wiring** (`src/hooks/useSessionNotifications.ts`): the preference
  `claude-react-web:notification-sound-enabled` lives in localStorage, default
  on — the same host-local model as the bell's `notifications-enabled` switch.
  Both the `toast` and `desktop` branches chime: turn complete →
  `turn-complete`; permission / question / plan-review → `attention`. The
  desktop branch only chimes when `notify()` / `notifyWithActions()` returned
  true (bell off or permission revoked stays silent, since nothing was shown).
  CLI notifications never chime. Toggling sound on plays a preview chime; the
  toggle click is a user gesture, so the context it creates can start running
  immediately (browser autoplay policy). The OS-level
  `silent` flags are unchanged: turn-complete and quiet CLI notifications stay
  `silent: true` so the synthesized chime is the only audible cue (and no OS
  sound doubles it up); permission requests keep their OS-level sound — their
  desktop notifications do not set `silent: true` because Windows can drop
  silent toasts, so on that one path the attention chime layers on top of the
  OS notification sound.
- **Toggle UI** (`src/components/NotificationMenu.tsx`): the header bell is
  now a menu trigger — clicking it opens a small anchored popover
  (`AnchoredPopover`, the `.notification-menu` floating surface registered in
  the design-language roster) with two rows: `Desktop notifications` (the
  existing `notifications.toggle` master switch, disabled when the
  Notification API is unsupported) and `Notification sound` (the localStorage
  chime preference). The bell glyph and `active` class still mirror the
  desktop-notification state at a glance; the tooltip copy points at the
  settings menu (`notify.tooltip.on` / `.off`), the rows are labeled through
  the runtime dictionary (`notify.menu.desktop` / `notify.menu.sound`), and
  the button/dialog aria label is `shell.notificationsAria`.

## Alternatives considered

**Audio file asset (`public/sounds/*.mp3`).** A file gives a memorable chime,
but requires shipping and licensing an asset, adds a fetch/decode path, and
the repo had no audio bundling. A couple of oscillator tones are all a
notification accent needs, and WebAudio works identically in the browser and
the Electron renderer.

**Drop `silent: true` and rely on the OS notification sound.** One-line
change, but it only covers the unfocused desktop path (in-app toasts stay
silent), cannot distinguish turn-complete from a permission request, and on
Windows + Chrome is subject to the Action Center silently dropping
stdout-status toasts.

**Server-backed setting in `config.json` (Global Settings → Appearance).**
Cross-host sync is not worth config plumbing here: the bell's master switch is
already localStorage, and the sound preference is a per-host personal choice.

**Chime for CLI notifications as well.** Low/medium CLI nudges are periodic
"still waiting" reminders; chiming on them would be noisy, and they were
already marked quiet.

**A second header icon button (speaker) next to the bell.** Rejected: an extra
toolbar icon for a secondary preference is chrome the user did not want; the
bell popover already groups both notification switches behind one button.

**Put the sound switch in the Theme popover or Global Settings → Appearance.**
Rejected: notification preferences belong with the bell, not with appearance,
and the settings modal's Appearance tab stages `config.json` fields behind a
Save button while this preference is a live localStorage toggle.

## Consequences

- The `skip` presentation (window focused on the very session that produced the
  event) stays completely silent — the user is watching it happen.
- Sound preferences are host-local: web and desktop do not sync (same as the
  bell master switch).
- In the browser the first chime requires a prior user gesture on the page
  (autoplay policy); Electron is unaffected. A chime that fires before any
  gesture is dropped — never replayed later.
- Unfocused permission requests play both the OS notification sound and the
  `attention` chime (the OS toast is deliberately non-silent so Windows does
  not filter it).
- `src/utils/notification-sound.test.ts` pins tone scheduling, the burst
  throttle, suspended-context resume, and the unlock cleanup;
  `src/hooks/useSessionNotifications.test.ts` pins which paths chime vs stay
  silent (disabled desktop notify, CLI notifications, preference off) and the
  toggle-with-preview behavior.
