// Client-side fan-out for the `settings-changed` server frame.
//
// The server sends one frame per changed durable settings store. Panels that
// are currently open subscribe to the store they read and refetch; no global
// state is involved, so unrelated screens do not re-render.

import type { SettingsStoreKind } from '../../shared/settings-sync'

const EVENT = 'crw:settings-changed'

export function notifySettingsChanged(store: SettingsStoreKind): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<SettingsStoreKind>(EVENT, { detail: store }))
}

export function subscribeSettingsChanged(
  store: SettingsStoreKind,
  listener: () => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = (event: Event): void => {
    if ((event as CustomEvent<SettingsStoreKind>).detail === store) listener()
  }
  window.addEventListener(EVENT, handler)
  return () => window.removeEventListener(EVENT, handler)
}