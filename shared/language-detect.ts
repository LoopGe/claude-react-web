// Language label detection for user-authored text.
//
// Pure and host-free so both the recap generator and the compact transcript
// builder share one implementation without dragging the recap state machine's
// I/O imports into a serializer.

/** Counts non-Latin script characters in user-role text and returns a
 *  language label, or null for Latin-script transcripts where the LLM has to
 *  infer English/French/Spanish/etc. from context. */
export function detectLanguage(userText: string): string | null {
  let cjk = 0
  let kana = 0
  let hangul = 0
  let cyrillic = 0
  let arabic = 0
  let hebrew = 0
  let thai = 0
  let devanagari = 0
  for (const ch of userText) {
    const cp = ch.codePointAt(0)
    if (cp == null) continue
    if (
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x3130 && cp <= 0x318f) ||
      (cp >= 0xa960 && cp <= 0xa97f) ||
      (cp >= 0xd7b0 && cp <= 0xd7ff)
    ) hangul++
    else if (cp >= 0x3040 && cp <= 0x30ff) kana++
    else if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x20000 && cp <= 0x2ebef) ||
      (cp >= 0x30000 && cp <= 0x3134f) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x2f800 && cp <= 0x2fa1f)
    ) cjk++
    else if (cp >= 0x0400 && cp <= 0x04ff) cyrillic++
    else if (cp >= 0x0600 && cp <= 0x06ff) arabic++
    else if (cp >= 0x0590 && cp <= 0x05ff) hebrew++
    else if (cp >= 0x0e00 && cp <= 0x0e7f) thai++
    else if (cp >= 0x0900 && cp <= 0x097f) devanagari++
  }
  const MIN = 4
  if (hangul >= MIN) return 'Korean (한국어)'
  if (kana >= MIN) return 'Japanese (日本語)'
  if (cjk >= MIN) return 'Chinese (中文)'
  if (cyrillic >= MIN) return 'Russian (Русский)'
  if (arabic >= MIN) return 'Arabic (العربية)'
  if (hebrew >= MIN) return 'Hebrew (עברית)'
  if (thai >= MIN) return 'Thai (ไทย)'
  if (devanagari >= MIN) return 'Hindi (हिन्दी)'
  return null
}
