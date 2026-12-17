// Client-facing connector account state (REST + WS frames + Plugin Center).
//
// The host registry owns every account, operation and authorization URL; the
// browser receives only this serialisable view and starts/cancels operations
// by key. All text is LocalizedText (or omitted so the client dictionary
// supplies the shared wording).

import type { LocalizedText } from './localized-text.js'
import type {
  ConnectorAccountActivationCopy,
  ConnectorAccountButton,
  ConnectorAccountPhase,
} from './connector.js'

export interface ConnectorAccountFailure {
  /** Plugin-supplied failure copy; omitted = client shared failure phrase. */
  message?: LocalizedText
  /** Non-translated diagnostics (e.g. CLI command + exit code). */
  diagnostics?: string[]
}

export interface ConnectorAccountOperationView {
  id: string
  operation: string
  phase: string
  /** Host-validated authorization page (HTTPS or loopback HTTP). */
  authorizationUrl?: string
  startedAt: number
  status: 'running' | 'done' | 'cancelled' | 'failed'
  failure?: ConnectorAccountFailure
  /** Success copy shown in the browser that started the operation. */
  notice?: LocalizedText
}

/** One connector account as rendered by Plugin Center. */
export interface ConnectorAccountClientEntry {
  key: string
  pluginId: string
  /** Optional overrides from the plugin's copy; the client falls back to its
   *  own dictionary keyed by phase/action. */
  title?: LocalizedText
  hint?: LocalizedText
  phase: ConnectorAccountPhase
  detail?: LocalizedText
  reason?: string
  buttons: ConnectorAccountButton[]
  /** Operation the activation banner's connect button starts. */
  activation?: { operation: string }
  /** Plugin wording for the activation banner; absent fields use the shared dictionary. */
  activationCopy?: ConnectorAccountActivationCopy
  /** Latest operation (running, or the most recent finished one). */
  operation?: ConnectorAccountOperationView
  updatedAt: number
}
