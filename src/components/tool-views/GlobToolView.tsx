// Glob tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { ToolCard, ToolTile } from '../ToolCard'
import { IconFolderSearch } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

/**
 * Pattern-only file matcher. Visually a stripped-down Grep — same row
 * layout, path as the muted second line.
 */
export function GlobToolView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const pattern = typeof input.pattern === 'string' ? input.pattern : null
  if (!pattern) return <div className="tool-input">{formatJson(input)}</div>

  const path = typeof input.path === 'string' ? input.path : null

  return (
    <ToolCard
      icon={<ToolTile tone="accent"><IconFolderSearch /></ToolTile>}
      title={<code className="grep-tool-pattern">{pattern}</code>}
      subtitle={path ?? undefined}
      toolUseId={toolUseId}
      copyValue={() => pattern}
      copyLabel={t('copy.pattern')}
      className="tool-card-glob"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    />
  )
}
