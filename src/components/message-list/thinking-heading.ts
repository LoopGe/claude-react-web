/** Latest heading/topic inside a reasoning body, mirroring opencode's
 *  `reasoningHeading`: picks the latest by position among ATX `#` headings,
 *  standalone bold lines (`**…**` / `__…__`), and HTML `<h1..6>` headings,
 *  falling back to the last setext heading (`===` / `---`). Partial/unclosed
 *  bold headings still streaming at the tail are ignored so the previous
 *  heading stays visible. Used by the Working status line ("思考中 · 主题") and
 *  the settled Thought row summary. */
export function thinkingHeading(src: string): string | null {
  if (!src) return null
  let bestAt = -1
  let bestText: string | null = null
  let setext: string | null = null
  let prevLine: string | null = null
  let offset = 0

  const consider = (at: number, candidate: string) => {
    const text = cleanHeading(candidate)
    if (text && at >= bestAt) {
      bestAt = at
      bestText = text
    }
  }

  if (src.includes('<')) {
    const html = lastHtmlHeading(src)
    if (html) consider(html.at, html.text)
  }

  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine
    const atx = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (atx) consider(offset, atx[1]!)
    const strong = /^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*$/.exec(line)
    if (strong) consider(offset, strong[1]!)
    if (prevLine !== null && prevLine.trim() !== '' && /^\s*(?:=+|-+)\s*$/.test(line)) {
      const text = cleanHeading(prevLine)
      if (text) setext = text
    }
    prevLine = line
    offset += rawLine.length + 1
  }
  return bestText ?? setext
}

function cleanHeading(raw: string): string {
  return raw
    .trim()
    .replace(/<[^>]+>/g, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function lastHtmlHeading(src: string): { at: number; text: string } | null {
  const re = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi
  let last: { at: number; text: string } | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    const text = cleanHeading(m[1]!.replace(/<[^>]+>/g, ''))
    if (text) last = { at: m.index, text }
  }
  return last
}
