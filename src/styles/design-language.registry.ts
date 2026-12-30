// The design-language surface roster: the single source of truth shared by
// the contract test (design-language.test.ts) and the documentation
// (.agents/docs/design-language.md). Adding a surface to the material means
// adding it here, styling it in glass-v2.css, and naming it in the doc — the
// contract checks all three stay in sync.
//
// Entries are selector fragments, not full selectors: the test asserts the
// fragment appears in the sheet and in the doc.

/** Glass: floating surfaces and menus (fill + blur + rim + elevation chain). */
export const FLOATING_SURFACES = [
  // glass.css-era roster
  'modal',
  'palette',
  'settings-panel',
  'git-panel',
  'panel-overlay-card',
  'perm-card',
  'ctx-menu',
  'model-picker',
  'cmd-picker',
  'file-picker',
  'profile-switcher__menu',
  'appearance-panel',
  'notification-menu',
  'hover-pop',
  'toast',
  'recap-window',
  'todo-panel',
  'monitor-bar',
  // popovers adopted with V2
  'schedule-picker',
  'project-pop',
  'subagent-swarm-pop',
  'ctx-orb-pop',
  'monitor-detail-pop',
  'todo-detail-pop',
  'stats-pop',
  'annotation-popover',
  'quote-selection-toolbar',
  'lightbox-toolbar',
  'tasks-panel',
  'terminal-panel',
  'dev-trace-menu',
  'project-picker-menu',
  'field-picker-menu',
  'search-panel',
  'plugin-dialog',
] as const

/** Paper: application-chrome cards at zero frost (edge + top rim). */
export const PAPER_SURFACES = [
  'side-card',
  'settings-group',
  'app-empty-state',
  'setup-card',
  'app-plugins-list',
  'plugin-detail-head',
  'marketplace-card',
  'marketplace-plugin-row',
  'snippet-row',
  'settings-skill-result-row',
  'settings-skill-frontmatter',
  'settings-skill-picker-row',
  'perm-preview',
  'approval-subject',
  'workflow-phase-group',
  'lightbox-error',
  'turn-minimap-card',
  'question-option',
  'question-inline-option',
  'profile-create-option',
  'appearance-skin-card',
  'settings-readonly-value',
  'mcp-app-frame',
  'settings-skill-row',
] as const

/** Message-stream cards: paper inside the transcript, never blurred. */
export const MESSAGE_CARDS = [
  'msg.assistant',
  'tool-card',
  'tool-group-card',
  'subagent-card',
  'workflow-card',
  'findings-card',
  'turn-changes-card',
  'work-run-card',
  'delivery-card',
  'mention-card',
] as const

/** Text-entry controls: the recessed well (shared family + custom inputs). */
export const TEXT_INPUTS = [
  'input.input',
  'textarea.textarea',
  'select',
  'git-commit-textarea',
  'git-new-branch-input',
  'tools-tab input',
  'tools-tab textarea',
  'question-other-input',
  'elicit-input',
  'perm-feedback-input',
  'schedule-custom input',
  'palette-search-field',
  'model-picker-search',
  'field-picker-search',
  'project-picker-search',
  'search-panel-input-row',
  'side-files-search',
  'git-panel-filter-bar',
  'appearance-bg-url',
  'settings-skill-picker-search',
] as const

/** Selection: accent 10% fill + 1px 35% ring. */
export const SELECTED_SURFACES = [
  'palette-item.selected',
  'model-picker-item.selected',
  'subagent-swarm-row.selected',
  'cmd-picker-item.active',
  'file-picker-item.active',
  'question-option.selected',
  'question-inline-option.selected',
  'profile-create-option.selected',
  'appearance-skin-card.active',
  'git-file-row.selected',
  'appearance-mode-btn.active',
  'sidebar-action-btn.active',
  'team-filter-chip.on',
  'composer-quote-card-active',
] as const

/** Hover: the neutral control plate; the accent stays reserved for selection. */
export const HOVER_SURFACES = [
  'palette-item:hover',
  'project-picker-row:hover',
  'field-picker-row:hover',
  'file-picker-item:hover:not(.active)',
  'cmd-picker-item:hover:not(.active)',
  'git-file-row-line:hover::before',
] as const

/** Controls: glass plates and chips (composer, segmented variant, badges). */
export const CONTROLS = [
  'composer-card',
  'prompt-suggestion-chip',
  'attachment-chip',
  'composer-quote-card',
  'scheduled-chip',
  'queued-msg',
  'transcript-recovery-waiting',
  'transcript-recovery-blocked',
  'schedule-preset',
  'file-preview-card',
  'msg-file-chip',
  'usage-action',
  'hooks-event-badge',
  'settings-skill-source-tabs',
  'settings-skill-source-btn',
  'git-panel-section-count',
  'settings-scope-toggle',
  'settings-scope-btn',
] as const

/** Glass status strips inside the transcript (they are not floating). */
export const STATUS_STRIPS = [
  'working-bar',
  'pinned-user-message',
  'chat-older-float-pill',
] as const

/** Tab lenses positioned by useSlidingLens. */
export const LENSES = [
  'session-nav-lens',
  'side-tab-lens',
  'settings-group-lens',
  'settings-leaf-lens',
  'shortcut-help-lens',
  'plugin-center-lens',
  'side-git-lens',
  'session-list-halo',
] as const