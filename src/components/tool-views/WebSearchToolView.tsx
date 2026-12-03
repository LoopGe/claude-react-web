// WebSearch tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { ToolCard } from '../ToolCard'
import { HoverHint } from '../HoverHint'
import { IconSearch } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

/**
 * Query in quotes (mono), allowed/blocked domain filters as muted chips
 * — visually parallels Grep / Glob so the "I'm searching X with these
 *   modifiers" pattern reads consistently across tools.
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

  const chips = (
    <>
      {allowed.length > 0 && (
        <HoverHint label={t('tool.allowedDomains')} side="top">
          <span className="pill tool-chip tool-chip-accent">
            {t('tool.onlySuffix', { domains: allowed.join(', ') })}
          </span>
        </HoverHint>
      )}
      {blocked.length > 0 && (
        <HoverHint label={t('tool.blockedDomains')} side="top">
          <span className="pill tool-chip">
            {t('tool.blockSuffix', { domains: blocked.join(', ') })}
          </span>
        </HoverHint>
      )}
    </>
  )

  return (
    <ToolCard
      icon={<IconSearch />}
      title={<code className="grep-tool-pattern">{t('msg.quotedText', { text: query })}</code>}
      chips={chips}
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
      toolUseId={toolUseId}
      copyValue={() => query}
      copyLabel={t('copy.query')}
      className="tool-card-websearch"
    />
  )
}
