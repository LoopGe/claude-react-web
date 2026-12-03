# Agent Note: Bash permission asks carry a model-authored intent line

Status: implemented

## Problem

The native tool-permission dialog asked only "The assistant wants to use Bash"
and showed the raw command beneath it. The CLI (and DSH) render a one-line,
human-readable intent — "是否允许修改 … 并执行临时脚本？" — which is what makes the
ask reviewable without reading the script. Native had no source for that line:
`canUseTool` carries no title/description, and the Bash tool schema never asked
the model for one.

## Decision

The intent sentence is MODEL-AUTHORED tool input, not UI-generated copy:

- `Bash` gains a `description` input (`server/providers/native/tools/bash.ts`):
  a bare verb phrase that completes "Allow the assistant to …", active voice,
  5-10 words, in the language of the user's request. The property text says
  "Always provide this field", but `required` does NOT list it and `validate`
  does not enforce it. That is deliberate: `updatedInputRefusal` schema-checks
  every hook `updatedInput` rewrite ([hook events note](2026-11-29-native-hook-remaining-events.md)),
  so a required UI label would let a legitimate command-only hook rewrite fail
  with "description is required". A permission-prompt label must never gate
  execution, and its absence degrades that line only.
- `PermissionDialog` (client) consumes it for Bash asks only:
  `request.title ?? "Allow the assistant to {description}?"`. The scoping is
  deliberate — other tools' `description` inputs (Agent/Task) and MCP inputs
  mean other things. When the intent is consumed the input preview drops its
  duplicate "Why" row; when absent, the generic tool headline remains.
- The whole dialog now renders through a new `permission` i18n namespace
  (en/zh), so the frame around the model text is localized: zh reads
  `是否允许{description}？`.

## Alternatives considered

- **Server-side aux-LLM summary per ask.** Covers every tool, but adds a model
  round-trip (latency + cost) to every permission prompt, and the classifier
  channel is already the auto-mode decision layer — summarizing and judging on
  the same call invites confusion.
- **Client-side heuristics over the command.** Brittle for pipelines, heredocs
  and ad-hoc scripts, and it cannot know intent.
- **Populating SDK-shaped `ctx.title`/`description` in native instead.** The
  same text would flow through the existing request fields, but those slots are
  a host/vendor display contract; the ask line is a render decision the dialog
  already owns (it also decides what to preview per tool).

## Consequences

- A model that omits `description` (or a replayed old log) falls back to the
  generic headline; nothing else changes, and "Show raw input" still exposes the
  full call.
- The field is guidance, not a gate: it cannot be schema-`required` while hook
  rewrites are schema-checked, so there is no runtime guarantee it is present —
  the schema text carries the model contract instead.
- The description is charged to the model's output on every Bash call (~10
  tokens) and rides the transcript/tool input; transcript cards keep rendering
  `command`, so the cards do not change.
- If a future provider sets `request.title`, the title wins and the preview
  keeps its "Why" row — the dialog only drops the duplicated row when the
  description actually became the headline.
