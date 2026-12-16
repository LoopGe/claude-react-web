# Agent Note: Skill catalog rides a durable sourced user message

Status: implemented

## Problem

The main thread's skill catalog was appended to the system prompt as
`<available_skills>`. That had the same defects the workspace instruction
chain shed: any skill change (override, reload, description-cap config edit)
rewrote the cached prompt prefix, what the model actually saw was not recorded
as a session event, transient discovery failures had no model-facing signal,
and compaction/resume/fork had no typed carrier to re-establish the catalog
from model history. DSH publishes the skill catalog as a durable sourced user
message; this decision adopts the same carrier shape for our native core.

## Decision

1. **Skill catalog is a durable sourced user message.**
   `source.kind: 'skill-catalog'`, `form: 'catalog'`, plus optional
   `update: true` (replacement), `incomplete: true` (discovery failure), and
   `entries: { name, description }[]` (the published entries; description is
   the normalized/capped string or `''` for name-only). It reuses the
   `user/message` event (`vocabulary/source.ts`), so no v3 event type is
   added; the `eventRequiresV3` format pin marks it v3-only. Replay preserves the typed
   source (`historyFromEvents`), so resume/fork carry the visible state and
   compaction naturally re-establishes the baseline (the floored history has
   no visible catalog message).
2. **Hidden from transcript and prompt-selection surfaces.**
   `projectNativeEventToSdkLine` returns `null` for the source (history
   paging, search, cache, render face), resumable previews skip it
   (`eligiblePrompt`), and no live conversation frame is emitted. The
   model-only message lives in the log and model history like an
   instruction-context message.
3. **Published by digest reconciliation** (`server/providers/native/skill-catalog.ts`).
   `foldVisibleSkillCatalog(history)` folds the latest visible catalog out of
   model history; `reconcileSkillCatalog(catalog, history)` digests the
   published entries + completeness and returns one message only when the
   catalog first appears, changes, empties, or its incomplete flag flips.
   An empty complete catalog with no visible predecessor publishes nothing;
   an empty catalog after a visible one publishes an explicit retirement. The
   catalog data comes from `NativeSkillCatalog.catalogFor(policy)` — the same
   policy/budget/description-cap renderer as `section()` — so policy
   overrides, the listing token budget, `skillCatalogDescriptionMaxLength`,
   and live reloads all surface as replacement messages. A listed entry with
   an empty description renders the plain `- name` line, so the entries alone
   determine both the rendered block and the digest.
4. **Rendered by** `server/providers/native/prompt/skill-catalog.ts`: one
   `<system-reminder>` frame (shared helper `prompt/frame.ts` with the
   instruction renderer) with an initial vs replacement intro, the
   `<available_skills>` block, the load-before-acting guidance, the
   incomplete-discovery notice and empty initial/update variants. A literal
   `</system-reminder>` in a line is escaped; the closing frame tag appears
   once.
5. **Round-top delivery.** The loop drains `LoopDeps.drainSkillCatalogContext`
   right after workspace instructions at the top of every round;
   `NativeSession.injectSkillCatalogContext` appends the durable message via
   `log.appendDurable` (atomic reservation + write + rollback on failure)
   before returning it to the loop, so a failed write leaves no phantom event
   and the next turn's reconcile publishes the delta exactly once. The
   instruction-context injection uses the same durable-append seam. The turn's
   frozen skill view is used for the whole turn, so a mid-turn reload lands
   on the next turn.
6. **Incomplete discovery is visible and retried.**
   `NativeSkillCatalog.isIncomplete()` is carried through the per-turn
   snapshot into the message's incomplete notice. At each turn start
   `NativeSession.retryIncompleteSkillDiscovery` re-runs
   `NativeSkillCatalog.reload()` when the previous pass was incomplete; a
   failed retry is warn-only and keeps the last-good incomplete snapshot
   (and does not replace `skillsReady`/`commandsReady`, so later turns are
   not poisoned by the retry failure). A recovered complete snapshot publishes
   a replacement message on that turn.
7. **Pricing.** The main thread's system prompt no longer carries
   `<available_skills>`. Visible skill-catalog messages are history tokens;
   the `Skills` breakdown row is carved out of the conversation residual
   after `Memory Files` (clamped so rows still sum to `totalTokens`), and
   `usage.skills.tokenCount` reports that carved value while
   `skillFrontmatter` keeps pricing the listing rows. The config key
   `skillCatalogDescriptionMaxLength` (live through `NativeConfigPort`)
   changes the entries digest, so a change publishes a replacement catalog
   on the next turn.
8. **Nested runs get an ephemeral catalog message.** `AgentToolDeps.skillCatalogContext`
   reconciles the nested run's scoped `skillView.catalog()` against its own
   ephemeral history through the same `reconcileSkillCatalog` digest; the loop
   drains it into `nestedHistory` after the prompt (fresh history gets the
   initial catalog; later rounds stay quiet unless it changes). The nested
   message is in-memory only — no main-log append and no transcript frame.
   `subagentSystem()` no longer carries `<available_skills>`, and
   `withSkillsSection` is removed.

## Alternatives considered

**Keep the catalog in the system prompt and append deltas as messages.**
Rejected: publishing deltas requires parsing catalog changes out of prose,
and the baseline still sits in the cached system prefix that every catalog
edit rewrites. Two carriers for one set of instructions have the same
ordering/precedence problem the instruction chain rejected.

**Add a dedicated `session/skill-catalog` durable event.** Rejected: a new
event type requires a v3 format/migration/exhaustive-switch change, while a
sourced `user/message` already exists, already replays its source, and is
already the carrier DSH uses.

**Publish the catalog on every turn or every reload.** Rejected: duplicate
messages churn context and invalidate the prompt cache; digest reconciliation
publishes only real changes.

**Suppress incomplete discovery silently and preserve last-good entries.**
Rejected: the model would trust a possibly partial catalog without knowing a
source was unreadable. The filled notice states that only confirmed skills
are listed, a lower-priority namesake may be selected, and discovery retries
on the next request; the snapshot still lists only confirmed entries.

## Consequences

- The system prompt stays byte-stable across skill catalog changes; catalog
  messages are append-only until compaction, resume and fork replay the typed
  source without duplicates.
- The transcript render face, search, resumable previews and session stats do
  not treat catalog messages as user turns; the durable log still records
  exactly what the model saw.
- A permanently unreadable or oversized skill keeps the catalog `incomplete`
  and triggers a warn-only discovery retry on each turn; every other source
  remains visible, and a later healthy read publishes the complete
  replacement.
- Before any catalog message exists (fresh session or a session with no
  skills and no prior catalog), there is neither a `Skills` row nor a
  `usage.skills` payload rather than a fabricated zero-token row; once
  published, both price visible catalog messages, not the static system
  section.
- A skill recovered by the turn-start incomplete-discovery retry becomes
  available to the model and `/name` resolution immediately, but the host's
  cached slash picker refreshes only on the next explicit reload/override —
  the retry does not broadcast `commands-changed` (accepted minor lag).
- The nested system prompt has no skill listing: each nested run receives an
  ephemeral initial catalog (and replacements if its scoped view changes
  mid-run) in its own history, never logged. `NativeSkillCatalog.section()`
  remains as the standalone `<available_skills>` block renderer retained for
  tests, not used by prompt assembly on either path.
- Older binaries reading a v3 log with this source accept the event but
  would render it as a plain user message (same limitation as
  instruction-source messages).

## Related

- [Skill catalog description cap and incomplete discovery](../feature/2026-12-16-skill-catalog-description-cap-and-incomplete-discovery.md)
  — the structured catalog data and completeness flag this message carries.
- [Workspace instructions ride durable sourced user messages](2026-12-15-workspace-instructions-as-messages.md)
  — the sibling carrier for the instruction chain, including the same
  transcript-hiding and pricing carve-out.
- [Native provider context composition](../feature/2026-11-25-native-context-composition.md)
  — the `Skills` row and payload this change reprices from history.
