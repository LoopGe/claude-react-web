// Presentational body for an Agent/Task subagent CONVERSATION from the main
// session mirror (filtered by parent_tool_use_id). Hosts: SubagentOverlay
// (drill-in) and the `subagent` resource preview.
//
// The overlay owns the chrome (header/breadcrumb/animation); this component is
// only the MessageList + the MCP Apps provider it needs.

import { MessageList } from './MessageList'
import { McpAppsProvider } from '../hooks/useMcpApps'
import { workRunStateForStatus } from './message-list/work-run'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { agentLiveScope, type ActiveSubagent, type PlanStatus, type ToolResultEntry, type ToolStatus, type TranscriptItem } from '../session-store/types'
import type { QuestionAnswerEntry } from '../utils/question-answers'
import { useT } from '../i18n/useT'

export function SubagentConversationBody({
  sessionId,
  currentId,
  current,
  items,
  toolStatus,
  toolResults,
  planStatus,
  planContent,
  questionAnswers,
  onBackgroundTool,
  replayReady = true,
  cwd,
  transcriptDetail,
}: {
  sessionId: string
  cwd?: string
  /** The toolUseId whose conversation is shown. */
  currentId: string
  current: ActiveSubagent
  items: TranscriptItem[]
  toolStatus?: ReadonlyMap<string, ToolStatus>
  toolResults?: ReadonlyMap<string, ToolResultEntry>
  planStatus?: ReadonlyMap<string, PlanStatus>
  planContent?: ReadonlyMap<string, string>
  questionAnswers?: ReadonlyMap<string, QuestionAnswerEntry[]>
  onBackgroundTool?: (toolUseId: string) => void
  /** Gates the empty state until the main history replay lands. */
  replayReady?: boolean
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
}) {
  const t = useT('transcript')
  const turnState = workRunStateForStatus(current.status)
  return (
    // Same-session MCP Apps context: a subagent can call the session's mcp
    // tools too, and its transcript renders through the same ToolUseBlock.
    // Lazy-demand keyed on mcp__ tool names — an mcp-free subagent transcript
    // costs nothing.
    <McpAppsProvider sessionId={sessionId}>
      <MessageList
        items={items}
        sessionId={sessionId}
        liveStoreId={sessionId}
        liveScope={agentLiveScope(currentId)}
        cwd={cwd}
        parentToolUseIdFilter={currentId}
        subagent={current}
        transcriptRevealKey={`subagent:${currentId}`}
        toolStatus={toolStatus}
        toolResults={toolResults}
        planStatus={planStatus}
        planContent={planContent}
        questionAnswers={questionAnswers}
        onBackgroundTool={onBackgroundTool}
        replayReady={replayReady}
        transcriptDetail={transcriptDetail}
        workRunTurnKey={currentId}
        workRunTurnState={turnState}
        // Subagents are not interactive — you can't type into them. The
        // default ChatEmptyState ("Type a message below…") would mislead, so
        // override with copy that explains why the body is empty.
        emptyStateContent={
          <div className="chat-messages-empty-side">
            <div className="chat-messages-empty-title">
              {current.status === 'running' ||
              current.status === 'background' ||
              current.status === 'pending'
                ? t('subagent.working')
                : t('subagent.noOutput')}
            </div>
            <div className="chat-messages-empty-hint">{t('subagent.autonomousHint')}</div>
          </div>
        }
      />
    </McpAppsProvider>
  )
}