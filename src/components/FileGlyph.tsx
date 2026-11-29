// Type badge for the compact file card: the extension-derived letter on a
// family-tinted rounded square (mapping + family classes live in
// utils/file-glyph.ts + chat.css). Decorative — the adjacent file name is
// the accessible content, so the badge is aria-hidden.

import { fileGlyphOf } from '../utils/file-glyph'

export function FileGlyph({ path }: { path: string }) {
  const { letter, family } = fileGlyphOf(path)
  return (
    <span className={`file-glyph file-glyph-${family}`} aria-hidden="true">
      {letter}
    </span>
  )
}
