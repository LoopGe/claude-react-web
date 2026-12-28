// Composer pure helpers: open-quote drill mention and scheduled-time formatting.

import { formatFileMention } from '../../shared/file-mention'

/** The editable open-quote drill string for a folder: `@dir/`, or `@"dir/` when
 *  the path needs quoting (the closing quote is left off so the word stays a
 *  forming trigger the picker keeps consuming). Settling adds the quote back. */
export function openDrillMention(path: string): string {
  const settled = formatFileMention(path, true)
  return settled.startsWith('@"') ? settled.slice(0, -1) : settled
}

export function formatScheduledRelative(fireAt: number, now: number): string {
  const remain = fireAt - now
  if (remain < 0) return 'now'
  const mins = Math.round(remain / 60_000)
  if (mins < 1) return 'in a few seconds'
  if (mins < 60) return `in ${mins}m`
  const d = new Date(fireAt)
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function formatScheduledExact(fireAt: number): string {
  return new Date(fireAt).toLocaleString()
}
