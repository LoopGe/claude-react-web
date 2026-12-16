// Read-only dialog showing a subagent's FULL on-disk transcript (the
// `subagents/agent-<id>.jsonl` the CLI writes for Agent-launched subagents)
// rendered through the SAME MessageList the main transcript uses. Content
// lives in a scratch SessionStore (useSubagentTranscriptStore); the hub
// pushes snapshot + incremental frames so a running background task's
// transcript fills in live.

import { SubagentTranscriptBody } from './SubagentTranscriptBody'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { Overlay } from './Overlay'
import { IconX } from './icons/ToolIcons'
import { useT } from '../i18n/useT'

export const SubagentTranscriptDialog = function SubagentTranscriptDialog({
  sessionId,
  agentId,
  label,
  visible = true,
  cwd,
  transcriptDetail,
  onClose,
}: {
  sessionId: string
  agentId: string
  label: string
  visible?: boolean
  /** Session working directory — relative paths in the transcript resolve
   *  against it. */
  cwd?: string
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
  onClose: () => void
}) {
  const t = useT('transcript')
  return (
    <Overlay
      variant="modal"
      open={visible}
      onClose={onClose}
      ariaLabel={t('subagent.transcriptAria', { label })}
      // ~860px: tool cards need more width than the old 620px text renderer.
      cardClassName="subagent-transcript-card"
      // Portal to body: opened from inside the TasksPanel overlay (an
      // animated ancestor that would otherwise clip the fixed backdrop).
      portal
    >
      <div className="subagent-transcript">
        <header className="subagent-transcript-header">
          <span className="subagent-transcript-title" title={agentId}>
            {label || agentId}
          </span>
          <span className="subagent-transcript-sub">{t('subagent.diskTranscript')}</span>
          <span className="subagent-transcript-spacer" />
          <button type="button" className="subagent-transcript-close" onClick={onClose} aria-label={t('action.close')}>
            <IconX size={14} />
          </button>
        </header>
        <SubagentTranscriptBody
          sessionId={sessionId}
          agentId={agentId}
          cwd={cwd}
          transcriptDetail={transcriptDetail}
          visible={visible}
          variant="dialog"
        />
      </div>
    </Overlay>
  )
}
