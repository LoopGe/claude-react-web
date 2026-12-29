// Browser-side concrete aliases for the generic WebSocket wire protocol.
//
// The canonical generic definitions live in `shared/ws-protocol.ts`.
// This file instantiates them with the browser's lightweight types
// (unknown for SDK messages, PermissionRequest for permission payloads)
// so the frontend never imports `@anthropic-ai/claude-agent-sdk`.

import type { PermissionRequest, SessionInfo, SlashCommand } from './types'
import type { SessionRecap } from '../shared/session-info.js'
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
// Instantiate generic frames with the browser's payload types.

export type WsSessionsSnapshot = shared.WsSessionsSnapshot<SessionInfo>
export type WsSessionUpdate = shared.WsSessionUpdate<SessionInfo>
export type WsSessionCreated = shared.WsSessionCreated<SessionInfo>
export type { WsSessionRemoved } from '../shared/ws-protocol.js'
export type WsGlobalPermissionRequest = shared.WsGlobalPermissionRequest<PermissionRequest>
export type { WsSubscribeResult, WsSubscribeResultReason } from '../shared/ws-protocol.js'
export type WsMessage = shared.WsMessage<unknown>
export type WsPermissionRequest = shared.WsPermissionRequest<PermissionRequest>
export type WsPermissionResolved = shared.WsPermissionResolved<shared.PermissionDecision>
export type WsSessionRecapUpdate = shared.WsSessionRecapUpdate<SessionRecap>
export type WsHookRunEvent = shared.WsHookRunEvent<HookRuntimeEvent>
export type { WsContextUsage, WsSessionStats, WsPromptSuggestion, WsTasksSnapshot, WsTasklistSnapshot, WsTeamSnapshot, WsGitSnapshot, WsMessageConsumed, WsTurnChanges, WsMessagesWithdrawn, WsAttached, WsTranscriptRebased, WsRebuildWaiting, RebuildBlocker, WsMessagesEvicted, WsMessageSteered, WsMessageQueued, WsSessionCleared, WsCommandsChanged, WsPong, WsError, PermissionDecision, WsAppPluginsSnapshot, WsAppPluginStateChanged, WsAppPluginContributionsChanged, WsAppPluginEvent, WsAppPluginPanelState, WsAppPluginRpcEvent, WsConnectorAccountsSnapshot, WsConnectorAccountChanged, WsSessionBadgesSnapshot, WsSessionBadgeChanged, WsWidgetPayload, WsCliNotification, CliNotification, WsSubagentTranscript, WsClientDebugRequest, WsUpdateInfo } from '../shared/ws-protocol.js'
export type { WsTerminalSnapshot, WsTerminalOutput, WsTerminalState, WsTerminalError, WsTaskOutput, WsAutomationsSnapshot, WsAutomationChanged, WsAutomationRunUpdated } from '../shared/ws-protocol.js'
export type { WsStreamEvents, WsStreamEventItem } from '../shared/ws-protocol.js'

export type WsServerFrame = shared.WsServerFrame<
  SessionInfo,
  unknown,
  PermissionRequest,
  shared.PermissionDecision,
  SessionRecap,
  SlashCommand,
  HookRuntimeEvent
>

export { WS_PATH, REBUILD_REQUIRED, WS_CAPABILITY_STREAM_EVENTS } from '../shared/ws-protocol.js'
