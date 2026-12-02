import type { FileSearchResult } from '../hooks/useFileSearch'

/** One row in the composer's `@` menu. Quotes, sessions and files share one
 *  flat render order so the keyboard index has exactly one meaning: the
 *  Composer builds the array, the picker only draws it.
 *
 *  The quote row carries the passage itself (`text`): settling it stores the
 *  formatted run in the host's quote side map and splices the `[Quote #N]`
 *  chip — the same path select-to-quote takes, no resolver involved. */
export type AtPickerRow =
  | { kind: 'quote'; id: string; label: string; subtitle: string; text: string }
  | { kind: 'session'; id: string; label: string; subtitle?: string }
  | { kind: 'file'; result: FileSearchResult }
