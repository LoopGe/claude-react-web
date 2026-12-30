## Design language

The app chrome speaks one material language on the default skin. The rules below are enforced by `src/styles/design-language.test.ts` against the roster in `src/styles/design-language.registry.ts`; the decision record is [`2026-12-10-liquid-glass-v2-material.md`](../notes/implemented/architecture/2026-12-10-liquid-glass-v2-material.md), and the two-skin model is [`2026-12-24-skin-consolidation.md`](../notes/implemented/simplification/2026-12-24-skin-consolidation.md).

### Layers

| Layer | Material | Where |
| --- | --- | --- |
| Glass | `--v2-glass-fill` (the skin's `--bg-elev` at 64% dark / 72% light) + `blur(10px) saturate(2)` + rim / inner line / caustic insets + sheen + grain | controls, floating surfaces, tab lenses |
| Paper | the same edge grammar without frost: `--v2-glass-border` + `inset 0 1px 0 var(--v2-glass-rim-top)` | chrome cards, transcript cards |
| Material | `material.css` maps M3 colour roles generated from the accent seed (`--md-sys-color-*`, written inline on `<html>`) onto the semantic tokens and neutralizes the `--v2-*` family into flat tonal surfaces | `material` skin only |
| Ink | text, code, semantic tints | content |

### Rules

1. Glass lives only on controls and floating surfaces. The transcript, its virtual list, and the drawer panels that host it never take a `backdrop-filter`.
2. Paper is the same material family at zero frost — never a second border language. Paper and transcript cards never blur.
3. Selection is the accent at 10% fill plus a 1px 35% ring (`--v2-selected-fill` / `--v2-selected-ring`); the accent is never the hover ground.
4. List rows hover on one neutral plate (`--v2-control-hover-fill`).
5. Controls disable at one opacity (`--v2-disabled-opacity`, 0.5). Semantic dimming (dormant rows, ghost states) keeps its own values.
6. Text entries sit in the recessed well (`--v2-field-fill` + `--v2-field-inset`); page-local focus halos layer on top of the inset.
7. Tab rows use the sliding lens (`useSlidingLens`; `data-ready` gates the first placement). No filled active tabs, no underlines.
8. V2 rules carry no skin exclusions and paint the default LiquidGlass skin. The `material` skin neutralizes the `--v2-*` token family in `material.css` (flat tonal surfaces, no blur); transparency (`data-transparency`) only changes the material's frost, never its rims or lenses.
9. Empty states share one muted small-text note (no italic, context-owned padding, identical panel-level breathing room).
10. System preferences win: `prefers-reduced-transparency: reduce` drops the frost exactly like the no-frost state; `prefers-reduced-motion: reduce` turns the lens/halo travel into a jump (the opacity fade stays).

### Surface roster

The registry is the machine-checked list. A new surface is added there first, then styled, then named here — the contract test fails if any of the three drifts.

**Floating (glass):** `modal`, `palette`, `settings-panel`, `git-panel`, `panel-overlay-card`, `perm-card`, `ctx-menu`, `model-picker`, `cmd-picker`, `file-picker`, `profile-switcher__menu`, `appearance-panel`, `notification-menu`, `hover-pop`, `toast`, `recap-window`, `todo-panel`, `monitor-bar`, `schedule-picker`, `project-pop`, `subagent-swarm-pop`, `ctx-orb-pop`, `monitor-detail-pop`, `todo-detail-pop`, `stats-pop`, `annotation-popover`, `quote-selection-toolbar`, `lightbox-toolbar`, `tasks-panel`, `terminal-panel`, `dev-trace-menu`, `project-picker-menu`, `field-picker-menu`, `search-panel`, `plugin-dialog`

**Paper (chrome):** `side-card`, `settings-group`, `app-empty-state`, `setup-card`, `app-plugins-list`, `plugin-detail-head`, `marketplace-card`, `marketplace-plugin-row`, `snippet-row`, `settings-skill-result-row`, `settings-skill-frontmatter`, `settings-skill-picker-row`, `perm-preview`, `approval-subject`, `workflow-phase-group`, `lightbox-error`, `turn-minimap-card`, `question-option`, `question-inline-option`, `profile-create-option`, `appearance-skin-card`, `settings-readonly-value`, `mcp-app-frame`, `settings-skill-row`

**Transcript (paper):** `msg.assistant`, `tool-card`, `tool-group-card`, `subagent-card`, `workflow-card`, `findings-card`, `turn-changes-card`, `work-run-card`, `delivery-card`, `mention-card`

**Text entries (well):** `input.input`, `textarea.textarea`, `select`, `git-commit-textarea`, `git-new-branch-input`, `tools-tab input`, `tools-tab textarea`, `question-other-input`, `elicit-input`, `perm-feedback-input`, `schedule-custom input`, `palette-search-field`, `model-picker-search`, `field-picker-search`, `project-picker-search`, `search-panel-input-row`, `side-files-search`, `git-panel-filter-bar`, `appearance-bg-url`, `settings-skill-picker-search`

**Selected:** `palette-item.selected`, `model-picker-item.selected`, `subagent-swarm-row.selected`, `cmd-picker-item.active`, `file-picker-item.active`, `question-option.selected`, `question-inline-option.selected`, `profile-create-option.selected`, `appearance-skin-card.active`, `git-file-row.selected`, `appearance-mode-btn.active`, `sidebar-action-btn.active`, `team-filter-chip.on`, `composer-quote-card-active`

**Hover:** `palette-item:hover`, `project-picker-row:hover`, `field-picker-row:hover`, `file-picker-item:hover:not(.active)`, `cmd-picker-item:hover:not(.active)`, `git-file-row-line:hover::before`

**Controls (glass plates/chips):** `composer-card`, `prompt-suggestion-chip`, `attachment-chip`, `composer-quote-card`, `scheduled-chip`, `queued-msg`, `transcript-recovery-waiting`, `transcript-recovery-blocked`, `schedule-preset`, `file-preview-card`, `msg-file-chip`, `usage-action`, `hooks-event-badge`, `settings-skill-source-tabs`, `settings-skill-source-btn`, `git-panel-section-count`, `settings-scope-toggle`, `settings-scope-btn`

**Status strips (glass, in-transcript):** `working-bar`, `pinned-user-message`, `chat-older-float-pill`

**Lenses:** `session-nav-lens`, `side-tab-lens`, `settings-group-lens`, `settings-leaf-lens`, `shortcut-help-lens`, `plugin-center-lens`, `side-git-lens`, `git-tabs-lens`, `resource-tabs-lens`, `session-list-halo`

### Choosing a material

1. **Does it float above the app or other content?** → glass: add it to `FLOATING_SURFACES`, give it the V2 fill/border/blur plus its elevation token chain, and add it to the `@supports not` fallback.
2. **Is it a card in the flow?** (chrome or transcript) → paper: edge + top rim, no `backdrop-filter`.
3. **Does it take text input?** → the well: use the shared `.input` family, or add the custom class to `TEXT_INPUTS`.
4. **Does it represent selection?** → the accent fill + ring recipe, never a full-strength accent border.
5. **Does it hover as a list row?** → the neutral hover plate; do not let the accent become the hover ground.

### Change process

- Add the class to `design-language.registry.ts`.
- Add the V2 rule without skin exclusions (no `!important`; sheet order does the cascade work). Material overrides live in `material.css`, scoped under `[data-skin="material"]`.
- Name it in this document — the contract test checks CSS ↔ registry ↔ doc.
- Floating surfaces also extend the no-`backdrop-filter` fallback.
- Changes to the material itself (a new layer, a new token family, a new flavour of selection) update the decision record in `.agents/notes/implemented/architecture/2026-12-10-liquid-glass-v2-material.md` in the same change.