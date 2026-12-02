// Export a session transcript to a Markdown file and trigger a browser
// download. Pure client-side — no server round-trip needed.

import type { Block, SdkMessage } from '../types'
import { extractMentionContext, splitUserContentSegments } from './file-blocks'
import { formatBytes } from './format'

/** The per-message Markdown body of a transcript export (no header). Pure —
 *  the download wrapper below adds the title/timestamp and triggers the save.
 *  Result frames contribute NOTHING: the retired divider's turns/duration/cost
 *  meta line is gone from every render surface (turn-tail spec, 2026-11-30). */
export function conversationMarkdownLines(messages: SdkMessage[]): string[] {
  const lines: string[] = []
  for (const msg of messages) {
    // Skip stream_event partials — the final assistant message has the
    // complete content.
    if (msg.type === 'stream_event') continue

    if (msg.type === 'user') {
      if (msg.isCompactSummary === true) continue
      // Check if this is a tool_result frame (synthetic) — skip those
      // for export since they're implementation detail.
      const content = msg.message?.content
      const hasToolResult = Array.isArray(content) &&
        (content as Array<{ type?: string }>).some((b) => b.type === 'tool_result')
      if (hasToolResult) continue

      const blocks = typeof content === 'string'
        ? [{ type: 'text', text: content } as Block]
        : Array.isArray(content) ? content as Block[] : []
      // §7.1: the export is user-facing prose. A sent message may carry the
      // server's injected `[mention-context …]` prefix — drop it here so the
      // file shows what the human typed, never another session's transcript.
      const { blocks: ownBlocks } = extractMentionContext(blocks)
      const blockSegments = ownBlocks.map((block) => splitUserContentSegments([block]))
      if (!blockSegments.some((segments) => segments.some((segment) => segment.type === 'file' || segment.type === 'mention' || segment.type === 'quote' || (segment.type === 'text' && segment.text !== '')))) continue

      lines.push('## You')
      lines.push('')
      // Text, mentions and quotes are one prose run PER BLOCK: mentions and
      // quotes split a block's text into segments for the UI's chips, but the
      // export keeps the block's line intact (a mention is plain `@path` text,
      // a quote plain `> …` markdown). Distinct blocks keep their own lines —
      // the block boundary flushes the run, so an image between two texts
      // separates them without exporting anything itself. File chips stay their
      // own lines.
      let prose = ''
      const flushProse = () => {
        if (prose !== '') {
          lines.push(prose)
          prose = ''
        }
      }
      for (const segments of blockSegments) {
        for (const segment of segments) {
          if (segment.type === 'text' || segment.type === 'mention' || segment.type === 'quote') prose += segment.text
          else if (segment.type === 'file') {
            flushProse()
            lines.push(`- 📎 ${segment.file.name} (${formatBytes(segment.file.size)})`)
          }
        }
        flushProse()
      }
      lines.push('')
    } else if (msg.type === 'assistant') {
      const text = extractText(msg)
      if (text) {
        lines.push('## Assistant')
        lines.push('')
        lines.push(text)
        lines.push('')
      }
    } else if (msg.type === 'system' && msg.subtype === 'error') {
      lines.push('## Error')
      lines.push('')
      lines.push(String(msg.error ?? 'unknown error'))
      lines.push('')
    }
  }
  return lines
}

/** Convert the SDK message array into Markdown and trigger a download. */
export function exportConversation(messages: SdkMessage[], title?: string): void {
  const lines: string[] = [
    `# ${title || 'Conversation'}`,
    '',
    `_Exported ${new Date().toISOString()}_`,
    '---',
    '',
    ...conversationMarkdownLines(messages),
  ]
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = sanitizeFilename(title || 'conversation') + '.md'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export function extractText(msg: SdkMessage): string | null {
  const content = msg.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts = (content as Array<{ type?: string; text?: string }>)
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
    return texts.length > 0 ? texts.join('\n\n') : null
  }
  return null
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_\-. ]/g, '').slice(0, 80) || 'conversation'
}

/** Export the full message array as JSON — useful for debugging and agent
 *  replay. Filters out stream_event partials (same as Markdown export). */
export function exportConversationJson(messages: SdkMessage[], title?: string): void {
  const filtered = messages.filter((m) => m.type !== 'stream_event')
  const json = JSON.stringify(filtered, null, 2)
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = sanitizeFilename(title || 'conversation') + '.json'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}
