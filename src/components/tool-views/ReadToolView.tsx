// Read tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { memo } from 'react'
import { ToolCard } from '../ToolCard'
import { FileGlyph } from '../FileGlyph'
import { formatJson } from '../../utils/format'
import { fileDirLabel } from '../../utils/file-display'
import type { ToolViewProps } from './shared'
import { FilePathTitle, readLineParams } from './shared'

/**
 * File-card heading: basename on top, muted subtitle (directory · line range)
 * below, 34px file-type tile at the left. Reads have no body — the file path
 * + range is the entire useful payload at the tool_use stage.
 */
export const ReadToolView = memo(function ReadToolView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  if (!input || typeof input !== 'object') {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const filePath = typeof input.file_path === 'string' ? input.file_path : null
  const offset = typeof input.offset === 'number' ? input.offset : null
  const limit = typeof input.limit === 'number' ? input.limit : null
  const pages = typeof input.pages === 'string' ? input.pages : null

  if (!filePath) return <div className="tool-input">{formatJson(input)}</div>

  // offset is 0-indexed (per Read tool spec), but humans expect 1-indexed
  // line numbers, so display as offset+1 .. offset+limit.
  let rangeText: string | null = null
  if (offset != null && limit != null) {
    rangeText = `lines ${offset + 1}–${offset + limit}`
  } else if (offset != null) {
    rangeText = `from line ${offset + 1}`
  } else if (limit != null) {
    rangeText = `first ${limit} lines`
  }
  if (pages) rangeText = rangeText ? `${rangeText} · pages ${pages}` : `pages ${pages}`

  const subtitle = [fileDirLabel(filePath), rangeText].filter(Boolean).join(' · ')

  return (
    <ToolCard
      icon={<FileGlyph path={filePath} />}
      heading={<FilePathTitle path={filePath} subtitle={subtitle || undefined} />}
      preview={{ path: filePath, params: readLineParams(offset, limit) }}
      toolUseId={toolUseId}
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
      className="tool-card-read"
    />
  )
})
