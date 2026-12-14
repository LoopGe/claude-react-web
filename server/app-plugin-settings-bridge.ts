// Translate App Plugin state events into the payload-free settings-changed
// frame. The WS registry already carries snapshot/state updates; this tag is
// for panels that read app-plugin data over REST (the marketplace catalog),
// including when the other host's desired change is reconciled here.

import type { AppPluginBroadcaster } from './app-plugins/event-bus.js'

export function forwardAppPluginSettings(
  manager: Pick<AppPluginBroadcaster, 'subscribeAppPlugins'>,
  publish: () => void,
): () => void {
  const sub = manager.subscribeAppPlugins()
  void (async () => {
    try {
      for await (const ev of sub.iterable) {
        // Widget payloads are ephemeral stream data, not a settings mutation.
        if (ev.kind !== 'plugin-event') publish()
      }
    } catch {
      // manager.shutdown() ends every subscriber; the loop exits here.
    }
  })()
  return sub.unsubscribe
}