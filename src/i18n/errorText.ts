// Structured-error → localized copy.
//
// The wire contract already carries a machine-readable `code` (see
// `src/transport/types.ts` ApiError.code, and `shared/control-errors.ts`).
// This module is the client half: it turns that code into dictionary keys and
// falls back to the server's English prose for anything the dictionary does not
// know yet — so a new server-side code degrades to today's behaviour instead of
// rendering a raw key or an empty panel.
//
// Server prose stays English on purpose: logs, the CLI, and any consumer that
// only reads `message` must keep seeing the same text regardless of the user's
// panel language.

import type { ControlErrorCode, ControlErrorInfo } from '../../shared/control-errors'
import type { ErrorsKey } from '../../shared/i18n/dictionaries/en/errors'
import { useLocale } from './useT'
import { bindT } from '../../shared/i18n/runtime'

/** Control-error codes → their dictionary keys. Typed as a full Record so a
 *  new `ControlErrorCode` member fails compilation here instead of silently
 *  falling back to English in every non-English locale. */
export const CONTROL_ERROR_KEYS: Record<ControlErrorCode, { title: ErrorsKey; hint: ErrorsKey }> = {
  'connection-closed': {
    title: 'control.connectionClosed.title',
    hint: 'control.connectionClosed.hint',
  },
  timeout: { title: 'control.timeout.title', hint: 'control.timeout.hint' },
  'spawn-failure': {
    title: 'control.spawnFailure.title',
    hint: 'control.spawnFailure.hint',
  },
}

/** Localized title/hint for a classified control error, or null when the raw
 *  message matched nothing (callers keep showing only the raw text). Unknown
 *  codes keep the classifier's English strings. */
export function useControlErrorText(
  info: ControlErrorInfo | null,
): { title: string; hint: string } | null {
  const locale = useLocale()
  if (!info) return null
  const keys = CONTROL_ERROR_KEYS[info.code as ControlErrorCode] as
    | { title: ErrorsKey; hint: ErrorsKey }
    | undefined
  if (!keys) return { title: info.title, hint: info.hint }
  const t = bindT(locale, 'errors')
  return { title: t(keys.title), hint: t(keys.hint) }
}

/** Localized secondary line for an ApiError carrying a structured code.
 *  Returns undefined when the error has no hint at all, so callers can spread
 *  it into toast options without branching. */
export function useApiErrorDetail(): (e: unknown) => string | undefined {
  const locale = useLocale()
  return (e: unknown) => {
    const shape = e as { code?: unknown; hint?: unknown } | null | undefined
    const code = typeof shape?.code === 'string' ? shape.code : undefined
    const keys = code ? CONTROL_ERROR_KEYS[code as ControlErrorCode] : undefined
    const t = bindT(locale, 'errors')
    if (keys) return t(keys.hint)
    return typeof shape?.hint === 'string' && shape.hint ? shape.hint : undefined
  }
}
