# Agent Note: Skill catalog description cap and incomplete-discovery reporting

Status: implemented

## Problem

The native skill catalog rendered raw `description` values from every
`SKILL.md` frontmatter with no length bound, so one oversized description
could consume the listing token budget and push later alphabetical entries
down to name-only. Skill-root discovery also collapsed every failure into an
empty scope: an ENOENT (no root) and a permission/I/O failure looked the same,
and a per-skill `readSkill` error was silently skipped. DSH distinguishes
confirmed absence from an incomplete observation and caps catalog
descriptions at 500 characters; this step prepares the same data before the
catalog carrier moves to a durable sourced message.

## Decision

- `listScope` (`server/skills.ts`) treats only `ENOENT` as a confirmed-empty
  scope. Any other `readdir` error (permission/I/O, or the root path is not a
  directory) returns an empty list marked `incomplete`. Per-skill `readSkill`
  failures keep the existing 413 invalid-record behavior; every other error
  skips that skill and marks the scope `incomplete`. `listSkills` ORs the flag
  across scopes and returns optional `incomplete?: true`;
  `NativeSkillPort.listSkills` mirrors that optional field.
- `NativeSkillCatalog` (`server/providers/native/skills.ts`) tracks an
  `incomplete` observation (port flag or a skipped/oversized skill body read)
  and exposes `isIncomplete()`. Its new `catalogFor(policy)` returns structured
  `{ entries: { name, description }[], lines, incomplete }` — the same
  policy/listing-budget/name-only renderer shared by `section()` and
  `listing()`. For `on` entries the description is whitespace-collapsed and
  trimmed, then capped (code-point safe) to
  `skillCatalogDescriptionMaxLength` with a `...` suffix; name-only or
  budget-downgraded entries carry `description: ''` and the old name-only
  line. An `on` entry with an empty description renders the name-only
  `- name` line, so the published entries alone determine the rendered
  listing and the durable-message digest.
- `config.json` gains `skillCatalogDescriptionMaxLength` (default 500, minimum
  3; invalid values warn and keep the default; not in `WRITABLE_CONFIG_KEYS`).
  It is read live through `NativeConfigPort` and pushed through the session's
  single `skillCatalogView` / `skillCatalogSnapshot` chokepoints.
  `excludedSkills` is deliberately not added: `skillLoadMode`,
  `enabledSkills`, and `skillOverrides` already exclude a skill from the
  catalog, the Skill tool, and `/name` invocation.

## Alternatives considered

**Treat every missing/unreadable skill root as empty (previous behavior).**
Rejected: an I/O or permission failure became indistinguishable from "no
skills", so the model could not be warned and later recovery could not be
signalled.

**Cap descriptions with the listing token budget only.** Rejected: the budget
degrades alphabetically later entries to name-only instead of bounding one
long description, and it is context-window dependent rather than a stable
contract.

**Add an `excludedSkills` config key.** Rejected: existing allowlist/override
mechanisms already express per-skill exclusion across every entry point.

**Hardcode the 500-character cap.** Rejected: DSH exposes it as
`catalogDescriptionMaxLength`; a live config key lets deployments tune prompt
size without a code change.

## Consequences

- The incomplete flag is exposed in `catalogFor()` / `view.catalog()`; the
  durable skill-catalog message renders the visible warning and retries
  incomplete discovery on the next turn
  ([skill catalog as durable messages](../architecture/2026-12-16-skill-catalog-as-durable-message.md)).
- A description-cap change applies from the next turn; user-facing `/`
  command descriptions and the Skills UI remain uncapped.
- Skill-root absence is `ENOENT`-only; an `ENOTDIR` root (a file where the
  skills directory is expected) reports incomplete instead of being silently
  ignored.

## Related

- [Skill catalog rides a durable sourced user message](../architecture/2026-12-16-skill-catalog-as-durable-message.md)
  — the message carrier, visible incomplete warning and next-turn retry.
- [Native provider context composition](2026-11-25-native-context-composition.md)
  — the composition table and Skills payload; after the durable-message step
  the `Skills` row prices visible catalog messages.
- [Shared `.agents/skills` roots](2026-11-30-agents-skills-shared-root.md) —
  the four-root scan order this classification feeds.
