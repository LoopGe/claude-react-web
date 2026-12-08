# Agent Note: i18n — subagent swarm, card, overlay, transcript and resource

Status: implemented

## Problem

The subagent family was the next cluster: `SubagentOverlay` 17, `SubagentCard`
15, `SubagentSwarm` 8, `SubagentTranscriptDialog` / `SubagentTranscriptBody` /
`SubagentConversationBody` 3 each and `ResourceSubagentBody` 5 — 54 strings.
The shapes were mostly dynamic:

1. **Counts with English plurals assembled by hand.** The swarm pill builds
   `${total} agent${plural}`, its aria label adds `in flight` and an optional
   `waiting in the background`, and the tool counts on the card/resource say
   `1 tool` / `2 tools`.
2. **Status words in a switch.** `SubagentOverlay` mapped the lifecycle enum to
   seven lowercase English labels; `SubagentCard` puts the raw enum into an
   `aria-label`.
3. **A shared body with two hosts.** `SubagentTranscriptBody` renders the disk
   transcript for both the dialog and the resource tab; its error/empty copy
   must be keyed once.

## Decision

1. **All subagent copy stays in `transcript` under `subagent.*`.** The
   transcript already owns `tool.childAgents` and `search.subagentConversation`,
   and `SubagentSwarm` already bound `useT('transcript')`. A new namespace would
   split one object across two tables.
2. **Plural keys for every count.** `subagent.pill`, `subagent.aria`,
   `subagent.ariaWaiting` and `subagent.popover` use `.one`/`.other`; the
   swarm's existing `msg.waiting` key is reused for the split chip. Tests pin
   the singular aria strings (`1 subagent in flight — open the list`,
   `1 subagent in flight, 1 waiting in the background — open the list`) and the
   popover labels (`Subagent in flight` / `Subagents in flight`).
3. **`subagent.tool.one/other` is a noun-only plural** (`tool` / `tools`; zh
   `个工具`), so both the card and the resource render `{count} {noun}` without
   duplicating the number in the dictionary value.
4. **Visible overlay statuses are translated; the card aria keeps the raw enum
   as a parameter.** `subagent.status.*` covers the seven labels the overlay
   shows; `SubagentCard`'s `Subagent status: {status}` keeps the machine value
   (tests assert exactly that, and the enum is data, like task status).
5. **Shared chrome stays shared.** The overlay's Back button reuses
   `dialog.back` from the dialog batch; Close reuses `action.close`.

## Alternatives considered

- **A new `subagent` namespace.** Rejected: `transcript` already renders the
  inline subagent cards and swarm, and every key in this batch describes an
  object the transcript owns.
- **Translating `SubagentCard`'s status parameter through the same status
  map.** Rejected for now: the aria string is asserted verbatim with the raw
  enum, and the enum is diagnostic data rather than prose. The visible overlay
  status is translated.
- **Keeping the tool count as `{count} tools` with a count placeholder.** The
  card's compact form renders the number in its own span and the noun only in
  `sr-only`; a noun-only plural serves both without a second key.

## Consequences

- Baseline tightens **445 → 391 strings / 86 → 79 files**; all seven subagent
  files are at 0.
- `SubagentSwarm`'s `rowDetail` now takes a `TFunction<'transcript'>`; the
  `Running {tool}` line and the popover row title use the same binding.
- `SubagentTranscriptBody` localizes both hosts (dialog + `subagent` resource)
  in one place; its `Failed to load transcript: {error}` and
  `No transcript on disk for this subagent.` strings are test-pinned and kept
  verbatim.
- `ResourceSubagentBody` still shows `current.status` raw in its meta line (the
  same data-as-status exception as the card aria); the surrounding labels,
  tool count and Open task button are localized.