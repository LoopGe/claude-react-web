/// <reference lib="dom" />
/// <reference types="vite/client" />

// Real-browser fixture for the Monitor-event fold: a settled Monitor launch
// followed by two event batches (CLI disk-replay shape). The row model must
// fold all three into ONE ToolGroupCard whose header reads
// `Monitor gh run watch 745 +2`; expanding reveals the launch card plus two
// ToolCard-anatomy MonitorEventView members.

import { createRoot } from 'react-dom/client'
import { MessageList } from '../../../src/components/MessageList'
import { ToolStatusProvider, ToolResultProvider } from '../../../src/hooks/usePlanStatus'
import { toTranscriptItem } from '../../../src/session-store/normalize'
import type { SdkMessage } from '../../../src/types'
import '../../../src/styles/index.css'

const launch: SdkMessage = {
  type: 'assistant',
  uuid: 'mon-launch',
  parent_tool_use_id: null,
  message: {
    role: 'assistant',
    content: [{
      type: 'tool_use',
      id: 'mon-launch-tu',
      name: 'Monitor',
      input: { command: 'gh run watch 745', description: 'CI run #745 状态跟踪' },
    }],
  },
} as unknown as SdkMessage

function batch(uuid: string, event: string): SdkMessage {
  const xml =
    '<task-notification><task-id>ci-task-745</task-id>' +
    '<summary>Monitor event: "CI run #745 状态跟踪"</summary>' +
    `<event>${event}</event></task-notification>`
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: xml }] },
  } as unknown as SdkMessage
}

const TOOL_RESULTS = new Map([['mon-launch-tu', {
  content: 'Monitor started (task ci-task-745, timeout 300000ms). You will be notified on each event.',
  isError: false,
}]])

const items = [
  toTranscriptItem(launch)!,
  toTranscriptItem(batch('mon-e1', 'jobs: verify=in_progress/pending'))!,
  toTranscriptItem(batch('mon-e2', 'jobs: verify=completed/success'))!,
]

createRoot(document.getElementById('root')!).render(
  <ToolStatusProvider value={new Map([['mon-launch-tu', 'success']])}>
    <ToolResultProvider value={TOOL_RESULTS}>
      <div className="chat" style={{ width: 860, height: 600, margin: '24px auto' }}>
        <MessageList
          items={items}
          toolGroupCards
          working={false}
          toolStatus={new Map([['mon-launch-tu', 'success']])}
          toolResults={TOOL_RESULTS}
        />
      </div>
    </ToolResultProvider>
  </ToolStatusProvider>,
)