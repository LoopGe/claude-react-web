// @vitest-environment node
// Every CSS scroll container must be classified. The overlay scrollbar is
// opt-in per scroller (useOverlayScrollbar attaches the DOM thumb and hides
// the native bar), so a new `max-height` + `overflow: auto` box that nobody
// wires silently ships the browser's own bar — the omission that produced the
// mention-context card, the queued dock, the workflow phase tree and the quote
// tooltip. This guard makes that decision explicit: an unclassified selector
// fails CI, and the fix is either wiring the hook, adding the selector to the
// native-hide list, or recording why a native bar is accepted.
//
// Pure file reading, same pattern as overlay-backdrop-scroll.test.ts.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { leafRules, readCss, stylesheets } from './contrast-test-utils'

const SCROLL_VALUES = /(?:^|\s)(auto|scroll|overlay)(?:\s|$)/

function scrollerSelectors(): Array<{ file: string; selector: string }> {
  const out = new Map<string, { file: string; selector: string }>()
  for (const file of stylesheets()) {
    for (const rule of leafRules(readCss(file))) {
      const scrollable = ['overflow', 'overflow-x', 'overflow-y'].some((prop) => {
        const value = rule.decls[prop]
        return value !== undefined && SCROLL_VALUES.test(value)
      })
      if (!scrollable) continue
      for (const part of rule.parts) {
        out.set(`${file}|${part}`, { file, selector: part })
      }
    }
  }
  return [...out.values()]
}

/** Selectors whose native bar is hidden by the CSS list in either engine.
 *  Derived from the sheets so the guard sees the actual rule, not a copy. */
function hiddenSelectors(): Set<string> {
  const out = new Set<string>()
  for (const file of stylesheets()) {
    for (const rule of leafRules(readCss(file))) {
      if (rule.decls['scrollbar-width'] !== 'none') continue
      for (const part of rule.parts) if (!part.includes('::')) out.add(part)
    }
  }
  return out
}

/** Selector -> component(s) that own its overlay attach. A selector can have
 *  more than one host (`.global-settings-body` is rendered by both the settings
 *  modal and the Plugin Center), and EACH host needs the hook — the guard
 *  verifies every listed file still imports it, so a rename/move cannot leave
 *  a dead entry and a second host cannot silently keep the native bar. */
const OVERLAY_WIRED: Record<string, string | string[]> = {
  '.composer-preview': 'src/components/Composer.tsx',
  '.automations-page-body': 'src/components/AutomationsPage.tsx',
  '.ctx-raw-rail': 'src/side-panel/context/ContextRawModal.tsx',
  '.ctx-raw-reader-body': 'src/side-panel/context/ContextRawModal.tsx',
  '.edit-diff-scroll': 'src/components/tool-views/EditWriteViews.tsx',
  '.file-viewer-code': 'src/components/file-preview/NumberedCode.tsx',
  '.file-viewer-md': 'src/components/file-preview/FilePreviewBody.tsx',
  '.full-diff-viewer .file-viewer-body': 'src/components/FullDiffViewer.tsx',
  '.git-file-diff': 'src/components/DiffView.tsx',
  '.modal-scroll-body': [
    'src/components/McpInstaller.tsx',
    'src/components/McpImportDialog.tsx',
    'src/components/McpExportDialog.tsx',
    'src/components/PluginCenter/PluginInstallDialog.tsx',
  ],
  '.git-panel-scroll': 'src/components/GitPanel.tsx',
  '.global-settings-body': [
    'src/components/GlobalSettingsModal.tsx',
    'src/components/PluginCenter/PluginCenterPage.tsx',
  ],
  '.mention-context-card-body': 'src/components/message-list/MentionContextCard.tsx',
  '.modal-list': 'src/components/DirectoryPicker.tsx',
  '.modal-section': 'src/components/PermissionDialog.tsx',
  '.model-picker-list': 'src/components/ModelPicker.tsx',
  '.monitor-bar-list': 'src/components/MonitorBar.tsx',
  '.palette-list': 'src/components/CommandPalette.tsx',
  '.pinned-user-message-list': 'src/components/PinnedUserMessage.tsx',
  '.side-page.plugin-panel-page': 'src/app-plugins/panel-ui/leaf-nodes.tsx',
  '.profile-activate-sessions': 'src/components/ProfileActivateDialog.tsx',
  '.profile-create-options': 'src/components/ProfileCreateDialog.tsx',
  '.project-picker-list': 'src/components/session-list/ProjectPicker.tsx',
  '.queued-messages': 'src/components/QueuedMessages.tsx',
  '.recap-window-body': 'src/components/RecapWindow.tsx',
  '.reset-config-body': 'src/components/ResetConfigDialog.tsx',
  '.search-panel-list': 'src/components/SessionSearchPanel.tsx',
  '.session-list': 'src/components/SessionList.tsx',
  '.settings-panel-body': 'src/components/SettingsPanel.tsx',
  '.setup-page': 'src/components/SetupPage.tsx',
  '.side-body': 'src/side-panel/SidePanel.tsx',
  '.snippets-manager-list': 'src/components/SnippetsManagerDialog.tsx',
  '.structured-panel .structured-body': 'src/components/StructuredPanel.tsx',
  '.structured-panel .structured-json': 'src/components/StructuredPanel.tsx',
  '.subagent-swarm-pop-list': 'src/components/message-list/SubagentSwarm.tsx',
  '.task-output': 'src/components/TaskOutputPane.tsx',
  '.tasks-panel-scroll': 'src/components/TasksPanel.tsx',
  '.tasks-row-result-body': 'src/components/task-parts.tsx',
  '.todo-panel-list': 'src/components/TodoChecklist.tsx',
  '.turn-review-diff-view': 'src/components/TurnDiffView.tsx',
  '.uploads-body': 'src/components/UploadsManagerDialog.tsx',
  '.workflow-phase-tree': 'src/components/WorkflowOverlay.tsx',
}

/** Thumb-less by intent: the element carries `os-hidden` in JSX instead of a
 *  CSS rule, so the hide lives with the component that renders it. */
const JSX_HIDDEN: Record<string, string> = {
  '.cmd-picker-list': 'src/components/CommandPicker.tsx',
  '.file-picker': 'src/components/FilePicker.tsx',
  '.error-fallback-message': 'src/components/ErrorBoundary.tsx',
}

/** Reviewed native bars. Every entry names why the browser bar is kept; a
 *  selector that is actually migrated later must leave this list, or the
 *  duplicate-classification check fails. */
const NATIVE_ACCEPTED: Record<string, string> = {
  '.appearance-panel': 'settings appearance panel: legacy native body',
  '.crash-log': 'root crash screen: hook-free by design, renders once the app is broken',
  '.ctx-menu': 'context menu: native menu scrolling',
  '.ctx-menu-items': 'context menu: native menu scrolling',
  '.ctx-submenu': 'context menu: native menu scrolling',
  '.diag-stderr': 'minor diagnostics raw output',
  '.field-picker-list': 'legacy native picker list (ProjectPicker is wired)',
  '.full-diff-body': 'raw text pane inside the overlay-wired FullDiffViewer body',
  '.git-commit-body': 'legacy native commit body',
  '.hooks-activity-output': 'minor hook activity raw output',
  '.marketplace-plugin-list': 'marketplace page list: legacy native body',
  '.memory-file-body': 'legacy native dialog body',
  '.monitor-detail-cmd': 'minor horizontal command line in a detail popover',
  '.monitor-detail-pop': 'anchored detail popover: native body',
  '.pdf-body': 'PDF viewport: document panning is native',
  '.perf-table-wrap': 'minor horizontal performance table',
  '.plan-annotation-popover': 'small floating comment popover: native body',
  '.plugin-dialog-body': 'app plugin host: plugin-owned content keeps its native bar',
  '.plugin-popover-body': 'app plugin host: plugin-owned content keeps its native bar',
  '.project-pop-path': 'minor horizontal path row in a popover',
  '.resource-snapshot-files': 'legacy native resource section',
  '.resource-task-details': 'legacy native resource section',
  '.settings-skill-picker-list': 'legacy native settings sub-panel',
  '.settings-skill-preview-content': 'legacy native settings preview',
  '.snippet-save-preview': 'small preview block in the save-snippet dialog',
  '.team-approval-plan-body': 'small plan preview inside the team approvals card',
  '.team-report-summary': 'task report summary preview inside the team card',
  '.todo-detail-pop': 'anchored detail popover: native body',
  '.update-dialog-body': 'legacy native dialog body',
}

const readSource = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')

describe('scrollbar coverage — every scroll container is classified', () => {
  const scrollers = scrollerSelectors()
  const hidden = hiddenSelectors()

  it('scans a real population', () => {
    expect(scrollers.length).toBeGreaterThan(50)
    expect(hidden.size).toBeGreaterThan(10)
  })

  it('has no unclassified scroller', () => {
    const unclassified = scrollers
      .filter(({ selector }) => !hidden.has(selector)
        && !(selector in OVERLAY_WIRED)
        && !(selector in JSX_HIDDEN)
        && !(selector in NATIVE_ACCEPTED))
      .map(({ file, selector }) => `${file}: ${selector}`)
    expect(
      unclassified,
      `Wire useOverlayScrollbar, add a native-hide rule, or record the native bar:\n${unclassified.join('\n')}`,
    ).toEqual([])
  })

  it('does not let an overlay entry silently count as hidden', () => {
    const contradictions = Object.keys(OVERLAY_WIRED)
      .filter((selector) => hidden.has(selector))
      .map((selector) => `${selector} is both overlay-wired and native-hidden`)
    expect(contradictions).toEqual([])
  })

  it('every overlay owner still imports the hook', () => {
    const violations = Object.entries(OVERLAY_WIRED)
      .flatMap(([selector, owners]) => (Array.isArray(owners) ? owners : [owners])
        .filter((owner) => !/useOverlayScrollbar|attachOverlayScrollbar/.test(readSource(owner)))
        .map((owner) => `${selector}: ${owner} has no overlay-scrollbar import`))
    expect(violations).toEqual([])
  })

  it('every JSX-hidden class still rides os-hidden', () => {
    const violations: string[] = []
    for (const [selector, owner] of Object.entries(JSX_HIDDEN)) {
      const classNameLiterals = [...readSource(owner).matchAll(/className=(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g)]
        .map((m) => m[1] ?? m[2] ?? m[3] ?? '')
      const cls = selector.slice(1)
      const found = classNameLiterals.some((literal) => {
        const tokens = literal.split(/\s+/)
        return tokens.includes(cls) && tokens.includes('os-hidden')
      })
      if (!found) violations.push(`${selector}: ${owner} no longer renders it with os-hidden`)
    }
    expect(violations).toEqual([])
  })

  it('has no stale registry entry', () => {
    const live = new Set(scrollers.map(({ selector }) => selector))
    const stale = [
      ...Object.keys(OVERLAY_WIRED),
      ...Object.keys(JSX_HIDDEN),
      ...Object.keys(NATIVE_ACCEPTED),
    ].filter((selector) => !live.has(selector))
    expect(stale, `registry entries with no scroll rule:\n${stale.join('\n')}`).toEqual([])
  })

  it('classifies each selector once', () => {
    const seen = new Map<string, string>()
    const duplicates: string[] = []
    for (const [selector, treatment] of [
      ...Object.keys(OVERLAY_WIRED).map((s) => [s, 'overlay'] as const),
      ...Object.keys(JSX_HIDDEN).map((s) => [s, 'jsx-hidden'] as const),
      ...Object.keys(NATIVE_ACCEPTED).map((s) => [s, 'native'] as const),
    ]) {
      if (seen.has(selector)) duplicates.push(`${selector}: ${seen.get(selector)} and ${treatment}`)
      seen.set(selector, treatment)
    }
    expect(duplicates).toEqual([])
  })
})
