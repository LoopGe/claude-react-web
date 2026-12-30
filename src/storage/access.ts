// Safe raw storage accessors.
//
// Every helper swallows storage failures (disabled storage, sandboxed iframe,
// quota exceeded) the same way the owners used to in their own try/catch, so
// callers can drop the boilerplate. Reads return null, writes return whether
// the value landed, removals are best-effort.
//
// Owners with special needs (injected StorageLike objects, storage-event
// scanning, quota diagnostics) stay allowlisted in the guard test and keep
// talking to the Storage object directly.

function local(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function session(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

export function readLocal(key: string): string | null {
  try {
    return local()?.getItem(key) ?? null
  } catch {
    return null
  }
}

export function writeLocal(key: string, value: string): boolean {
  try {
    const storage = local()
    if (!storage) return false
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function removeLocal(key: string): void {
  try {
    local()?.removeItem(key)
  } catch {
    /* best-effort */
  }
}

export function readSession(key: string): string | null {
  try {
    return session()?.getItem(key) ?? null
  } catch {
    return null
  }
}

export function writeSession(key: string, value: string): boolean {
  try {
    const storage = session()
    if (!storage) return false
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export function removeSession(key: string): void {
  try {
    session()?.removeItem(key)
  } catch {
    /* best-effort */
  }
}

/** Remove every sessionStorage key starting with one of the prefixes. */
export function removeSessionByPrefixes(prefixes: readonly string[]): void {
  try {
    const storage = session()
    if (!storage) return
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i)
      if (key && prefixes.some((prefix) => key.startsWith(prefix))) storage.removeItem(key)
    }
  } catch {
    /* best-effort */
  }
}
