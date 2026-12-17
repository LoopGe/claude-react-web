# Agent Note: Remove native behavior prompt sections

Status: implemented

## Problem

The native system prompt carried seven behavior/tone sections adapted from the
pinned Claude Code CLI prompt: Communicating with the user, Tone and style,
Doing tasks, Executing actions with care, Delivering work, Corrections, and
Pronouns. Measured across the default prompt they totalled 13,969 characters
(about 3,495 estimated tokens), roughly 70% of the 20,013-character base
prompt. Neither the behavior rules nor that prompt weight had a counterpart in
DeepSeek Harness, whose system prompt holds only identity, a one-line persona,
and tool guidance; most of the removed prose restates model-default behavior
or is supplied by a project's own workspace instructions.

## Decision

`server/providers/native/prompt/behavior.ts` exports
`BEHAVIOR_SECTIONS: readonly PromptSection[] = []`. The module, the export and
the `renderSystem` registration loop are kept so the prompt structure and
section ordering stay unchanged and a future section remains a local edit.
The seven section texts and constants are deleted.

Native prompts now start at identity, then tool guidance, then the per-turn
overlay (persona instruction, team policy, memory, environment, sandbox, MCP
instructions).
Behavior relies on the model's defaults, workspace instructions (durable
sourced user messages), and tool guidance; destructive-action protection
remains enforced by the permission broker rather than prompt text.

`behavior.test.ts` pins the empty list; `native-session.test.ts` pins that the
sections are absent from both main and nested prompts while persona <
environment ordering still holds.

## Alternatives considered

**Delete `behavior.ts` and its registration loop outright.** Rejected in favor
of keeping the empty `BEHAVIOR_SECTIONS` export: the registry call site in
`native-provider.ts` does not need to change, and re-adding a section later
stays a local text edit in the file's established slot (orders 10–70, both
prompt variants).

**Compress the seven sections into one or two compact sections (~1.5–2k
characters).** Rejected: trimming to a subset would still keep a product-level
behavior layer that DSH does not have, and the token cost stays non-trivial.
The full removal captures the whole ~3.5k-token saving; if specific rules are
missed, a single targeted section can be added back through the kept array.

**Keep the sections as-is.** Rejected: the measured prompt weight was the
motivating problem, and the content largely duplicates model defaults.

## Consequences

The default system prompt shrinks by about 14k characters (roughly 3.5k
estimated tokens); the remaining base is identity + tool guidance. Sessions no
longer receive default instructions for outcome-first replies, progress
updates, pronoun usage, coding-style restraint, or asking before risky
actions; those behaviors now depend on the model's defaults and workspace
instructions, while the permission broker still gates tools. The CLI prompt
extracts and design spec remain as historical references, not active prompt
sources.

## Related

- [Native memory loading, behavior guidance, and Bash execution semantics
  (superseded behavior sections)](../feature/2026-11-27-native-memory-and-behavior.md)
- [Workspace instructions ride durable sourced user messages](../architecture/2026-12-15-workspace-instructions-as-messages.md)
