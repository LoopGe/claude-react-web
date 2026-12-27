// Server-side concrete aliases for the generic WebSocket wire protocol.
//
// The canonical generic definitions live in `shared/ws-protocol.ts`.
// This file instantiates them with the server's full SDK types
// (SDKMessage, PermissionRequestSnapshot, PermissionDecisionSummary,
// SessionInfo) so that `server/ws.ts` and the rest of the server get
// precise typing without pulling in `shared/` directly.

import type { SDKMessage, SlashCommand } from '../shared/sdk-shapes/index.js'
import type {
  PermissionDecisionSummary,
  PermissionRequestSnapshot,
  SessionInfo,
  SessionRecap,
} from './session-types.js'
import type { HookRuntimeEvent } from '../shared/hooks.js'
import type * as shared from '../shared/ws-protocol.js'

// --- inbound (client → server) -----------------------------------------------
// These need no type parameters — re-export directly.
export type {
  WsSubscribe,
  WsUnsubscribe,
  WsPing,
  WsSubagentTranscriptSubscribe,
  WsSubagentTranscriptUnsubscribe,
  WsTaskOutputSubscribe,
  WsTaskOutputUnsubscribe,
  WsTeamSubscribe,
  WsTeamUnsubscribe,
  WsTerminalSubscribe,
  WsTerminalUnsubscribe,
  WsTerminalCreate,
  WsTerminalInput,
  WsTerminalResize,
  WsTerminalResync,
  WsTerminalClose,
  WsAppPluginMediaSubscribe,
  WsAppPluginMediaUnsubscribe,
  WsClientFrame,
} from '../shared/ws-protocol.js'

// --- outbound (server → client) ----------------------------------------------
// Instantiate generic frames with the server's concrete payload types.

export type WsSessionsSnapshot = shared.WsSessionsSnapshot<SessionInfo>
export type WsSessionUpdate = shared.WsSessionUpdate<SessionInfo>
export type WsSessionCreated = shared.WsSessionCreated<SessionInfo>
export type { WsSessionRemoved } from '../shared/ws-protocol.js'
export type WsGlobalPermissionRequest = shared.WsGlobalPermissionRequest<PermissionRequestSnapshot>
export type WsMessage = shared.WsMessage<SDKMessage>
export type WsPermissionRequest = shared.WsPermissionRequest<PermissionRequestSnapshot>
export type WsPermissionResolved = shared.WsPermissionResolved<PermissionDecisionSummary>
export type WsSessionRecapUpdate = shared.WsSessionRecapUpdate<SessionRecap>
export type WsHookRunEvent = shared.WsHookRunEvent<HookRuntimeEvent>
export type { WsSubscribeResult, WsSubscribeResultReason } from '../shared/ws-protocol.js'
export type { WsContextUsage, WsSessionStats, WsPromptSuggestion, WsGitSnapshot, WsTasklistSnapshot, WsTeamSnapshot, WsMessageConsumed, WsTurnChanges, WsMessagesWithdrawn, WsAttached, WsTranscriptRebased, WsRebuildWaiting, RebuildBlocker, WsMessagesEvicted, WsMessageSteered, WsMessageQueued, WsSessionCleared, WsCommandsChanged, WsPong, WsError, WsAppPluginsSnapshot, WsAppPluginStateChanged, WsAppPluginContributionsChanged, WsAppPluginEvent, WsAppPluginPanelState, WsConnectorAccountsSnapshot, WsConnectorAccountChanged, WsSessionBadgesSnapshot, WsSessionBadgeChanged, WsSubagentTranscript, WsClientDebugRequest, WsUpdateInfo } from '../shared/ws-protocol.js'
export type { WsTerminalSnapshot, WsTerminalOutput, WsTerminalState, WsTerminalError, WsTaskOutput, WsAutomationsSnapshot, WsAutomationChanged, WsAutomationRunUpdated } from '../shared/ws-protocol.js'
export type { WsStreamEvents, WsStreamEventItem } from '../shared/ws-protocol.js'

export type WsServerFrame = shared.WsServerFrame<
  SessionInfo,
  SDKMessage,
  PermissionRequestSnapshot,
  PermissionDecisionSummary,
  SessionRecap,
  SlashCommand,
  HookRuntimeEvent
>

export { WS_PATH, REBUILD_REQUIRED, WS_CAPABILITY_STREAM_EVENTS } from '../shared/ws-protocol.js'
