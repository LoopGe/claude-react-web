import type { FileSearchResult } from '../hooks/useFileSearch'

/** One row in the composer's `@` menu. Quotes, sessions, files and the typed-URL
 *  entry share one flat render order so the keyboard index has exactly one
 *  meaning: the Composer builds the array, the picker only draws it.
 *
 *  The quote row carries the passage itself (`text`): settling it stores the
 *  formatted run in the host's quote side map and splices the `[Quote #N]`
 *  chip — the same path select-to-quote takes, no resolver involved.
 *
 *  The `url` row is a typed-only source's menu affordance (spec §5): it inserts
 *  the `@url:` prefix and the user pastes the link. No chip, no candidate list;
 *  the server resolves the finished token at send time. */
export type AtPickerRow =
  | { kind: 'quote'; id: string; label: string; subtitle: string; text: string }
  | { kind: 'url' }
  | { kind: 'session'; id: string; label: string; subtitle?: string }
  /** An action mention candidate (phase 5.2). Typed-only: the row inserts its
   *  token (`@agent:…` / `$skill` / `@plugin:…`), never a chip. */
  | { kind: 'action'; action: 'agent' | 'skill' | 'plugin'; name: string }
  | { kind: 'file'; result: FileSearchResult }
