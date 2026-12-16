// WebSearch tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { ToolCard, ToolTile } from '../ToolCard'
import { IconSearch } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

/**
 * Query in quotes (mono), allowed/blocked domain filters folded into the
 * muted second-line subtitle — visually parallels Grep / Glob so the
 * "I'm searching X with these modifiers" pattern reads consistently.
 */
export function WebSearchToolView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const query = typeof input.query === 'string' ? input.query : null
  if (!query) return <div className="tool-input">{formatJson(input)}</div>

  const allowed = Array.isArray(input.allowed_domains)
    ? (input.allowed_domains as string[]).filter((d) => typeof d === 'string')
    : []
  const blocked = Array.isArray(input.blocked_domains)
    ? (input.blocked_domains as string[]).filter((d) => typeof d === 'string')
    : []

  const subtitle = [
    allowed.length > 0 ? t('tool.onlySuffix', { domains: allowed.join(', ') }) : null,
    blocked.length > 0 ? t('tool.blockSuffix', { domains: blocked.join(', ') }) : null,
  ].filter(Boolean).join(' · ')

  return (
    <ToolCard
      icon={<ToolTile tone="accent"><IconSearch /></ToolTile>}
      title={<code className="grep-tool-pattern">{t('msg.quotedText', { text: query })}</code>}
      subtitle={subtitle || undefined}
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
      toolUseId={toolUseId}
      copyValue={() => query}
      copyLabel={t('copy.query')}
      className="tool-card-websearch"
    />
  )
}
