// Host-wide notification hub for shared settings stores.
//
// The shared-store poller publishes a store tag when another host (or a local
// writer) changed the durable file; every SessionConnection forwards it as a
// `settings-changed` frame so open settings panels can refetch.

import type { SettingsStoreKind } from '../shared/settings-sync.js'

export type SettingsChangeListener = (store: SettingsStoreKind) => void

export class SettingsChangeHub {
  private readonly listeners = new Set<SettingsChangeListener>()

  publish(store: SettingsStoreKind): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(store)
      } catch {
        // A connection teardown race must not block the other listeners.
      }
    }
  }

  subscribe(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}