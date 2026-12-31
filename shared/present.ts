// Deliverable declarations made through the Present tool (`present` in DSH).
// The tool records paths, not file contents; the transcript's turn-tail
// delivery cards read successful calls from the conversation.

/** Canonical native tool name. */
export const PRESENT_TOOL_NAME = 'Present'

/** True when a tool name's successful call renders no transcript card: its
 *  outcome is carried by a dedicated surface (Present → the turn-tail delivery
 *  card). A failed call stays visible as an ordinary tool-error row — the
 *  delivery card only exists for a successful call, so hiding a failure would
 *  leave no trace at all. */
export function isTranscriptHiddenToolName(name: unknown): boolean {
  return name === PRESENT_TOOL_NAME
}

/** Hard per-call ceiling. The schema recommends 1-2 / at most 4. */
export const PRESENT_MAX_FILES = 8

/** One file's path plus the optional user-facing description. */
export interface PresentedFile {
  path: string
  description?: string
}

/** Tolerant input reader used by the transcript. The tool itself validates
 *  paths against the Session filesystem; this reader only keeps well-shaped
 *  `{ path, description? }` entries from a raw tool_use input. */
export function presentFilesFromInput(input: unknown): PresentedFile[] {
  const files = (input as { files?: unknown } | null | undefined)?.files
  if (!Array.isArray(files)) return []
  const out: PresentedFile[] = []
  for (const raw of files) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const path = (raw as { path?: unknown }).path
    if (typeof path !== 'string' || path.trim() === '') continue
    const description = (raw as { description?: unknown }).description
    const entry: PresentedFile = { path: path.trim() }
    if (typeof description === 'string' && description.trim() !== '') entry.description = description.trim()
    out.push(entry)
  }
  return out
}
