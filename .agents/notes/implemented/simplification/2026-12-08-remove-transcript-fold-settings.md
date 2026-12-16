# Agent Note: removing the transcript-fold settings

Status: implemented

## Problem

Two preferences gated the transcript's tool-group rendering: `toolGroupCards`
(fold consecutive tool calls into group cards) and `autoExpandRunningGroups`
(a running group opens itself and stays open through the turn). Both shipped
default-ON, but each carried a full mirror of itself — global config,
lightweight and full `GET /config` payloads, a writable config key, a
per-session override, `SessionMeta` persistence, restart/fork/clear carry
paths, settings rows in two surfaces, and an alternate rendering branch in
the row model. The OFF states were documented but rare, and every new
transcript feature had to keep both paths coherent.

## Decision

The fold and the running-group auto-expand are no longer settings; both
behaviors are unconditional.

1. `buildTranscriptRows` always runs `foldToolGroupRows`; there is no
   unfolded row model. (Partially superseded 2026-12-16: the standard
   transcript-detail preset now uses the flat tool-group row model again so
   Work Run is the single fold layer — see
   [Work Run turn-level transcript density](../feature/2026-12-09-work-run-transcript-density.md).
   The removed user settings stay removed; classic and the legacy fallback
   still fold tool groups.)
2. `ToolGroupCard` always treats `summary.anyRunning` as the live signal:
   a running member force-opens the group and the turn latch keeps it open
   through the turn, then the settle-hold collapses it. A running group's
   header badge remains the standing signal while folded.
3. AskUserQuestion and SubmitPlan still never enter a group — they render
   as their own QuestionCard / PlanCard, so plan/question decisions keep
   auto-expanding independent of the tool-group machinery.
4. Both keys were removed from `ConfigFile` / `ServerConfig` defaults and
   `WRITABLE_CONFIG_KEYS`, from both `/config` responses, from the reset
   key list, from `SessionInfo` / `SessionMeta` / persistence coercion, from
   the create-body whitelist and validation, and from `POST
   /sessions/:id/prefs`. The client `GlobalPrefs` / `SessionPrefs` contract,
   the global Appearance tab, the session Appearance tab, and the restart
   body no longer carry them.
5. Old inputs degrade quietly: an existing `config.json` with either key
   loads and ignores it; an old persisted session meta drops it at coercion;
   a stale client sending either key on create or prefs has it dropped by
   the route whitelist rather than 400ing.

## Alternatives considered

- **Keep both settings default-ON.** The status quo. Two toggle rows, two
  override resolvers and two rendering paths stay alive for an OFF state
  that mainly existed because the feature shipped behind a flag.
- **Keep only the global `toolGroupCards` toggle.** Still leaves an
  unfolded rendering path to maintain everywhere (main transcript, overlays,
  search previews, side chat), which was the larger cost.
- **Remove the UI but keep the wire/config keys as hidden overrides.** Keeps
  the per-session inheritance contract in the type system and tests without
  a user-facing control — permanent plumbing with no discoverable use.

## Consequences

- One row model and one fold path: the main transcript, subagent/workflow
  overlays, search previews and side chat all render identically and no
  longer thread two preference props through six components.
- Users who relied on the OFF states lose them; the unfolded presentation is
  gone. The running badge still reports progress on a folded group, and the
  group remains clickable.
- No migration step: nothing replaces the keys, so old configs and metas are
  simply ignored. Removing them from `WRITABLE_CONFIG_KEYS` also prevents a
  future `PUT /config` from writing dead keys back.