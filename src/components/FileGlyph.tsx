// Type glyph for the compact file card: common formats render a drawn
// document silhouette (category mark inside, family-tinted via the
// `file-glyph-<family>` classes in chat.css); everything else keeps the
// extension-derived letter tile (mapping in utils/file-glyph.ts). `bare`
// drops the tile for chip-sized contexts (resource tab labels).
// Decorative — the adjacent file name is the accessible content, so the
// glyph is aria-hidden. All fills/strokes are currentColor: the family
// class owns the ink, themes swap it for free.

import type { ReactNode } from 'react'
import { fileGlyphOf, type FileGlyphKind } from '../utils/file-glyph'

// 24×24 sheet with a folded top-right corner; marks sit in the lower body.
const SHEET = 'M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z'
const FOLD = 'M14 2v6h6'

function Mark({ kind }: { kind: FileGlyphKind }): ReactNode {
  switch (kind) {
    case 'markdown':
      return <text x="12" y="18.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">M↓</text>
    case 'text':
      return <path d="M8 12.5h8M8 15.5h8M8 18.5h5" />
    case 'code':
      return <path d="M9.5 12.5 7 15.5l2.5 3M14.5 12.5l2.5 3-2.5 3M13 11.8l-2 7.4" />
    case 'table':
      return <path d="M7 12.5h10v7H7zM7 16h10M12 12.5v7" />
    case 'image':
      return (
        <>
          <circle cx="9.3" cy="12.9" r="1.2" fill="currentColor" stroke="none" />
          <path d="M7 19.2l3.4-4.4 2.4 2.9 1.9-2.3 2.3 3.8z" fill="currentColor" stroke="none" />
        </>
      )
    case 'video':
      return <path d="M10.2 12.2l5.6 3.4-5.6 3.4z" fill="currentColor" stroke="none" />
    case 'audio':
      return (
        <>
          <path d="M14.5 11.5v6" />
          <circle cx="12.7" cy="17.6" r="1.8" fill="currentColor" stroke="none" />
        </>
      )
    case 'archive':
      return <path d="M12 10.5v1.2m0 1.6v1.2m0 1.6v1.2M10.8 18.6h2.4v2h-2.4z" />
    case 'pdf':
      return <text x="12" y="18.4" textAnchor="middle" fontSize="6.4" fontWeight="700" fill="currentColor" stroke="none">PDF</text>
    case 'word':
      return <text x="12" y="18.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">W</text>
    case 'excel':
      return <text x="12" y="18.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">X</text>
    case 'ppt':
      return <text x="12" y="18.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">P</text>
    case 'html':
      return (
        <>
          <circle cx="12" cy="15.5" r="3.4" />
          <path d="M8.6 15.5h6.8M12 12.1c1.4 1.9 1.4 4.9 0 6.8-1.4-1.9-1.4-4.9 0-6.8Z" />
        </>
      )
    case 'json':
      return <text x="12" y="18.8" textAnchor="middle" fontSize="9" fontWeight="700" fill="currentColor" stroke="none">{'{ }'}</text>
    case 'yaml':
      return <path d="M8.5 12.5h2M8.5 15.5h2M8.5 18.5h2M12.5 12.5h3.5M12.5 15.5h3.5M12.5 18.5h3.5" />
    case 'config':
      return (
        <>
          <path d="M7.5 13.2h9M7.5 17.4h9" />
          <circle cx="10.2" cy="13.2" r="1.4" fill="currentColor" />
          <circle cx="14" cy="17.4" r="1.4" fill="currentColor" />
        </>
      )
    case 'lock':
      return (
        <>
          <path d="M10 14.6v-1.4a2 2 0 0 1 4 0v1.4" />
          <rect x="8.8" y="14.6" width="6.4" height="4.6" rx="1" fill="currentColor" stroke="none" />
        </>
      )
    case 'git':
      return (
        <>
          <path d="M9 11.8v7M9 13.5c3 0 5.5 1 5.5 3.5" />
          <circle cx="9" cy="11.5" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="9" cy="19" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="14.7" cy="17.6" r="1.3" fill="currentColor" stroke="none" />
        </>
      )
    case 'env':
      return (
        <>
          <circle cx="9.5" cy="15.5" r="1.9" />
          <path d="M11.4 15.5h5.4M14.6 15.5v2M16.8 15.5v1.6" />
        </>
      )
    case 'terminal':
      return <path d="M8 12.8l3 2.7-3 2.7M12.5 18.6h4" />
  }
}

export function FileGlyph({ path, bare = false }: { path: string; bare?: boolean }) {
  const { letter, family, kind } = fileGlyphOf(path)
  // Bare: the drawn mark alone, no tile ground and no letter fallback — for
  // compact chip contexts (the resource tab strip) where the 34px tile would
  // dwarf the label. Unknown formats render nothing (caller keeps its text).
  if (kind === null) {
    if (bare) return null
    return (
      <span className={`file-glyph file-glyph-${family}`} aria-hidden="true">
        {letter}
      </span>
    )
  }
  return (
    <span className={bare ? `file-glyph-inline file-glyph-${family}` : `file-glyph file-glyph-${family}`} aria-hidden="true">
      <svg
        className="file-glyph-svg"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={SHEET} fill="currentColor" fillOpacity="0.12" />
        <path d={FOLD} />
        <Mark kind={kind} />
      </svg>
    </span>
  )
}
