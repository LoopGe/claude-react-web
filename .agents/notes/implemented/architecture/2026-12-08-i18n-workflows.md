# Agent Note: i18n — workflow card/overlay and the schedule picker

Status: implemented

## Problem

The workflow cluster was next: `WorkflowOverlay` 15, `WorkflowCard` 14 and
`SchedulePicker` 14 — 43 strings. The shapes:

1. **Workflow counts and statuses.** The card builds `N phase(s)` / `N agent(s)`
   by hand and puts the raw status in an aria label; the overlay maps the
   lifecycle enum to four status words and counts active/failed children per
   phase.
2. **A synthetic grouping bucket.** The overlay groups children by phase and
   uses a local `(ungrouped)` sentinel as the map key, which also rendered as the
   visible phase title.
3. **The schedule picker is composer chrome.** Its presets are relative-time
   labels (`In 10 minutes`, `Tonight 18:00`, …) built from a module-level table,
   and its dialog title doubles as the confirm button.

## Decision

1. **Workflow copy joins `transcript` under `workflow.*`.** The card and overlay
   are transcript surfaces, like `subagent.*`; a new namespace would split the
   same tool result across tables. `workflow.status.*` keeps the four visible
   overlay states; the card's status aria keeps the raw enum (data, same rule as
   the subagent card).
2. **Plural keys for phases and agents** (`workflow.phases`,
   `workflow.agents`) and for the phase summary's active/failed counts
   (`workflow.active`, `workflow.failed`; the ` · ` separator stays in JSX).
3. **The ungrouped bucket becomes an invisible sentinel.** `UNGROUPED` is now
   `\u0000ungrouped` (a map key only); the render maps it to
   `workflow.ungrouped` so the visible title is translated without changing the
   grouping identity.
4. **SchedulePicker stays in `chat.composer.schedule.*`.** It is composer
   chrome next to the existing scheduled-message keys. `PRESET_REL` stores a
   key plus its millisecond offset, and the tonight/morning branches pick
   `composer.schedule.{tonight,tomorrowEvening,todayMorning,tomorrowMorning}`.
   The dialog title and confirm button share `composer.schedule.pickerTitle`.

## Alternatives considered

- **A new `workflow` namespace.** Rejected: the card sits in the transcript
  tool stream and the overlay mirrors `SubagentOverlay`; `transcript` already
  owns that vocabulary.
- **Keeping `(ungrouped)` as both key and title.** Rejected: a module constant
  cannot call `useT`, and a translated map key would change grouping when the
  locale changes.
- **A separate `schedulePicker` namespace.** Rejected: the picker is opened by
  the composer's send control and already has neighboring scheduled-message
  keys in `chat`.

## Consequences

- Baseline tightens **391 → 348 strings / 79 → 76 files**; all three files are
  at 0.
- SchedulePicker tests pin the dialog name `Schedule send` and the `10 minutes`
  preset; the English values are unchanged. WorkflowOverlay's child-row click
  test is unaffected.
- `WorkflowCard`'s phase/agent counts now come from `t.plural`, so the zh card
  reads `2 个阶段` / `3 个代理` instead of the old English-only suffix.
- `WorkflowOverlay`'s status/empty/phase copy is keyed; the tool/child labels
  and phase titles from the workflow record remain data.