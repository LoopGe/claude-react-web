/** Lightweight client-side parser for SKILL.md frontmatter + body. */

import { parseFrontmatterLines } from '../../shared/skills'

export interface ParsedSkillContent {
  /** All frontmatter key-value pairs in original order. */
  frontmatter: Record<string, string>
  /** Markdown body after the closing `---`. */
  body: string
  /** Set when the content cannot be parsed as valid SKILL.md. */
  parseError?: string
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s
}

/**
 * Parse a SKILL.md file content into structured frontmatter and body.
 *
 * Delegates the pair grammar to the server's `parseFrontmatterLines()` so
 * behaviour stays consistent — including YAML plain multi-line scalars and
 * `>`/`|` block scalars — but returns *all* key-value pairs instead of just
 * `name` and `description`.
 */
export function parseSkillContent(raw: string): ParsedSkillContent {
  const normalized = stripBom(raw)
  const lines = normalized.split(/\r?\n/)

  if (lines[0]?.trim() !== '---') {
    return { frontmatter: {}, body: raw, parseError: 'Content does not start with YAML frontmatter (---)' }
  }

  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  if (end < 0) {
    return { frontmatter: {}, body: raw, parseError: 'Missing closing --- for frontmatter' }
  }

  const frontmatter: Record<string, string> = {}
  for (const { key, value } of parseFrontmatterLines(lines.slice(1, end))) {
    frontmatter[key] = value
  }

  const body = lines.slice(end + 1).join('\n').trimStart()
  return { frontmatter, body }
}
