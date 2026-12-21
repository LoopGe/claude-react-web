// Fixed-density heuristic token estimate shared by the native context
// composition and the provider-agnostic compact transcript budget.
//
// The structural constants mirror DSH's token-meter estimator so the two
// harnesses price identical content comparably; the CJK arm is the deliberate
// divergence — chars/4 underprices Chinese ~4-6×, and Chinese is a core usage
// scenario here.

/** Fixed text-density estimate for non-CJK characters. */
export const CHARS_PER_TOKEN = 4

/** Codepoint ranges priced at one token per character: CJK punctuation,
 *  kana, CJK Unified Ideographs (incl. Extension A and B), Hangul syllables,
 *  and fullwidth forms. */
const CJK_RANGES: Array<[number, number]> = [
  [0x3000, 0x303f], [0x3040, 0x30ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xac00, 0xd7af], [0xff00, 0xffef],
  [0x20000, 0x2a6df],
]

function isCjk(cp: number): boolean {
  return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}

/** Price text at the CJK-aware fixed density: 1 token per CJK codepoint,
 *  1/CHARS_PER_TOKEN per other character, ceiled. Iterates by codepoint so
 *  astral characters count once. */
export function estimateText(text: string): number {
  let units = 0
  for (const ch of text) units += isCjk(ch.codePointAt(0)!) ? 1 : 1 / CHARS_PER_TOKEN
  return Math.ceil(units)
}
