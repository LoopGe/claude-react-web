/** Process-realm lazy access to Koffi's CommonJS entry. */
import { createRequire } from 'node:module'
import type koffi from 'koffi'

export type Koffi = typeof koffi

let cached: Koffi | undefined

/** Load Koffi on the first Win32 native operation. */
export function requireKoffi(): Koffi {
  if (cached !== undefined) return cached
  cached = createRequire(import.meta.url)('koffi') as Koffi
  return cached
}
