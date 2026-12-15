/** Minimal process-realm lazy require for the vendored Win32 FFI code. */
import { createRequire } from 'node:module'

export function createLazyRequire<T>(specifier: string, _url?: string): () => T {
  let cached: T | undefined
  return () => {
    if (cached !== undefined) return cached
    cached = createRequire(import.meta.url)(specifier) as T
    return cached
  }
}
