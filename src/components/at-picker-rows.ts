import type { FileSearchResult } from '../hooks/useFileSearch'

/** One row in the composer's `@` menu. Sessions and files share one flat
 *  render order so the keyboard index has exactly one meaning: the Composer
 *  builds the array, the picker only draws it. */
export type AtPickerRow =
  | { kind: 'session'; id: string; label: string; subtitle?: string }
  | { kind: 'file'; result: FileSearchResult }
