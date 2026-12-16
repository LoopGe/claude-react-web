// Grep tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { memo } from 'react'
import { ToolCard, ToolTile } from '../ToolCard'
import { IconSearch } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

/**
 * Pattern in quotes as the title, and the search modifiers collapsed into
 * the muted second-line subtitle (path · glob/type · output_mode · flags ·
 * context · head_limit) — order mirrors how a human reads
 * `rg "pattern" --glob='*.tsx' src/`.
 */
export const GrepToolView = memo(function GrepToolView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const pattern = typeof input.pattern === 'string' ? input.pattern : null
  if (!pattern) return <div className="tool-input">{formatJson(input)}</div>

  const path = typeof input.path === 'string' ? input.path : null
  const glob = typeof input.glob === 'string' ? input.glob : null
  const type = typeof input.type === 'string' ? input.type : null
  const outputMode = typeof input.output_mode === 'string' ? input.output_mode : null
  const caseInsensitive = input['-i'] === true
  const multiline = input.multiline === true
  const headLimit = typeof input.head_limit === 'number' ? input.head_limit : null
  const before = typeof input['-B'] === 'number' ? (input['-B'] as number) : null
  const after = typeof input['-A'] === 'number' ? (input['-A'] as number) : null
  const context = typeof input['-C'] === 'number' ? (input['-C'] as number) : null

  const subtitleParts = [
    path,
    glob
      ? t('tool.globPrefix', { glob })
      : type
        ? t('tool.typePrefix', { type })
        : null,
    outputMode && outputMode !== 'files_with_matches' ? outputMode : null,
    caseInsensitive ? '-i' : null,
    multiline ? t('tool.multiline') : null,
    context != null
      ? `±${context}`
      : before != null || after != null
        ? [before != null ? `-B${before}` : '', after != null ? `-A${after}` : ''].filter(Boolean).join(' ')
        : null,
    headLimit != null ? t('tool.headLimit', { limit: headLimit }) : null,
  ].filter((part): part is string => Boolean(part))
  const subtitle = subtitleParts.length > 0 ? subtitleParts.join(' · ') : undefined

  return (
    <ToolCard
      icon={<ToolTile tone="accent"><IconSearch /></ToolTile>}
      title={<code className="grep-tool-pattern">{t('msg.quotedText', { text: pattern })}</code>}
      subtitle={subtitle}
      toolUseId={toolUseId}
      copyValue={() => pattern}
      copyLabel={t('copy.pattern')}
      className="tool-card-grep"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    />
  )
})
