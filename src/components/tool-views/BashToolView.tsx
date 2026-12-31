// Bash / PowerShell tool_use view — shares one component across both
// tools (same input shape: command, description, run_in_background,
// timeout), branching on `toolName` to swap the prompt glyph.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { memo } from 'react'
import { useBackgroundTool } from '../../hooks/useBackgroundTool'
import { useInWorkRunTool } from '../message-list/work-run-tool-context'
import { ToolCard, ToolTile } from '../ToolCard'
import { AnimatedDetails } from '../AnimatedCollapse'
import { IconTerminal } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

const BASH_FOLD_THRESHOLD = 240
const BASH_PREVIEW_LINES = 3
const BASH_SINGLE_LINE_PREVIEW = 200

/**
 * Compact one-liner header (`$ command` + description subtitle) so a long
 * stretch of bash hops doesn't bury the transcript in nested JSON. Long
 * or multiline commands collapse into <details> with the first 3 lines
 * as a preview — the model often pipes here-docs that easily exceed the
 * fold threshold.
 *
 * Also serves the `PowerShell` tool (same input shape: command,
 * description, run_in_background, timeout). The `toolName` prop swaps
 * the prompt glyph: `$` for Bash, `PS>` for PowerShell — both are
 * universally recognised shell prompts and disambiguate the language
 * at a glance when both tools appear in the same transcript.
 */
export const BashToolView = memo(function BashToolView({ input, toolName, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  // Hook first (before the early return below) — the session-level
  // background action from the BackgroundTool context.
  const backgroundTool = useBackgroundTool()
  const inWorkRun = useInWorkRunTool()
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const command = typeof input.command === 'string' ? input.command : ''
  const description = typeof input.description === 'string' ? input.description : null
  const inBackground = input.run_in_background === true
  const timeoutMs = typeof input.timeout === 'number' ? input.timeout : null
  const isPowerShell = toolName === 'PowerShell'
  const promptGlyph = isPowerShell ? 'PS>' : '$'

  const lines = command.split('\n')
  const tooLong = command.length > BASH_FOLD_THRESHOLD || lines.length > BASH_PREVIEW_LINES
  const isSingleLineLong = lines.length === 1 && command.length > BASH_FOLD_THRESHOLD
  const previewText = isSingleLineLong
    ? command.slice(0, BASH_SINGLE_LINE_PREVIEW) + '…'
    : lines.slice(0, BASH_PREVIEW_LINES).join('\n')
  const remaining = lines.length - BASH_PREVIEW_LINES

  const subtitle = [
    description,
    inBackground ? t('tool.background') : null,
    timeoutMs != null ? formatBashTimeout(timeoutMs) : null,
  ].filter(Boolean).join(' · ')

  // Title is the first line of the command (the most informative bit at a
  // glance); the body holds the full command (folded if long).
  const titleLine = (
    <span className="bash-tool-line">
      <span className="bash-tool-prompt" aria-hidden>{promptGlyph}</span>
      <code className="bash-tool-command">
        {tooLong ? previewText : command}
      </code>
    </span>
  )

  return (
    <ToolCard
      icon={<ToolTile tone="neutral"><IconTerminal /></ToolTile>}
      title={titleLine}
      subtitle={subtitle ? (
        <span title={description ?? undefined}>{subtitle}</span>
      ) : undefined}
      toolUseId={toolUseId}
      copyValue={() => command}
      copyLabel={t('copy.command')}
      shellCommand={command}
      // Per-card background action: only a FOREGROUND shell command is
      // backgroundable (`run_in_background: true` already detached at spawn)
      // and only when the parent wired the session action in. ToolCard
      // further gates on the card still running.
      onBackground={!inBackground && toolUseId && backgroundTool ? () => backgroundTool(toolUseId) : undefined}
      className="tool-card-bash"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    >
      {/* Inside a Work Run timeline the expanded shell detail already shows
          the full command; the collapsed row drops this fold hint. */}
      {!inWorkRun && tooLong && (
        <div className="bash-tool-body">
          <AnimatedDetails
            className="bash-tool-collapsible"
            summary={(
              <span className="bash-tool-fold-hint">
                {remaining > 0
                  ? t.plural('diff.moreLines', remaining, { count: remaining, total: lines.length })
                  : t('cmd.showFull', { chars: command.length })}
              </span>
            )}
          >
            <pre className="bash-tool-full"><code>{command}</code></pre>
          </AnimatedDetails>
        </div>
      )}
    </ToolCard>
  )
})

function formatBashTimeout(ms: number): string {
  if (ms >= 60_000) {
    const m = Math.round((ms / 60_000) * 10) / 10
    return `timeout ${m}m`
  }
  if (ms >= 1000) return `timeout ${Math.round(ms / 1000)}s`
  return `timeout ${ms}ms`
}
