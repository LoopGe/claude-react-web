import type { FileSearchResult } from '../hooks/useFileSearch'
import type { TabDotStatus } from '../utils/session-status'

/** One row in the composer's `@` menu. Quotes, sessions, files and the typed-URL
 *  entry share one flat render order so the keyboard index has exactly one
 *  meaning: the Composer builds the array, the picker only draws it.
 *
 *  The quote row carries the passage itself (`text`): settling it removes the
 *  `@query` word and adds a pending quote CARD to the composer quote strip —
 *  the same destination select-to-quote uses, no resolver involved.
 *
 *  The `url` row is a typed-only source's menu affordance (spec §5): it inserts
 *  the `@url:` prefix and the user pastes the link. No chip, no candidate list;
 *  the server resolves the finished token at send time. */
export type AtPickerRow =
  | { kind: 'quote'; id: string; label: string; subtitle: string; text: string }
  | { kind: 'url' }
  /** A session whose transcript the send path snapshots. `status` is the SAME
   *  dot vocabulary the sidebar/tabs use (`tabDotStatus`: working / waiting /
   *  err / dormant / ended, null = live & unmarked) and `statusText` its
   *  matching sentence; both are affordances, never gates — a terminated
   *  session's transcript is still a valid reference. */
  | { kind: 'session'; id: string; label: string; subtitle?: string; status?: TabDotStatus; statusText?: string }
  /** An action mention candidate (phase 5.2). Typed-only: the row inserts its
   *  token (`@agent:…` / `$skill` / `@plugin:…`), never a chip. `hint` is what
   *  the token will DO (phase 7.8): a subagent starts, a body is injected, or —
   *  for a plugin — its own one-line description when the server knows it. */
  | { kind: 'action'; action: 'agent' | 'skill' | 'plugin'; name: string; hint: string }
  /** A plugin mention source's typed-prefix row (`@jira:`), shown on a bare
   *  `@` so the source is discoverable without calling it (phase 5.3). */
  | { kind: 'sourceHint'; sourceId: string; prefix: string; title: string }
  /** One candidate from a plugin source. Typed-only: settling inserts
   *  `@<prefix><id>` and the server resolves it at send time. */
  | { kind: 'source'; sourceId: string; prefix: string; title: string; id: string; label: string; description?: string }
  | { kind: 'file'; result: FileSearchResult }
