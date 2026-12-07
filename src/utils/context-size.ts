// Human-readable model context-window sizes. The stored value is always a
// positive integer number of tokens; the settings input also accepts `128K`
// / `1M` so the user can type the capacity the same way it is displayed.

export const DEFAULT_MODEL_CONTEXT_WINDOW = 1_000_000

const UNIT_MULTIPLIERS: Readonly<Record<string, number>> = { k: 1_000, m: 1_000_000 }

/** Parse a typed context size. Returns undefined for anything that is not a
 *  positive, whole token count (`1.5M` rounds to 1,500,000). */
export function parseContextSize(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/,/g, '')
  const match = /^(\d+(?:\.\d+)?)\s*(k|m)?$/i.exec(cleaned)
  if (!match) return undefined
  const amount = Number(match[1])
  // A bare token count has to be whole; a fractional unit is fine because the
  // product lands on whole tokens (`1.5M` = 1,500,000).
  if (!match[2] && !Number.isInteger(amount)) return undefined
  const value = Math.round(amount * (match[2] ? UNIT_MULTIPLIERS[match[2].toLowerCase()] : 1))
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function formatContextSize(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens % 1_000 === 0) return `${tokens / 1_000}K`
  return String(tokens)
}
