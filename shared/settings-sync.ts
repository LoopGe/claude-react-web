// Durable settings stores shared by the web and desktop hosts.
//
// A `settings-changed` server frame carries one of these tags; the client
// refetches only the open panels that read that store. Keep the set in sync
// with the server's shared-store poller.

export type SettingsStoreKind =
  | 'config'
  | 'mcp'
  | 'connectors'
  | 'snippets'
  | 'agents'
  | 'uploads'
  | 'ui-state'
  | 'app-plugins'