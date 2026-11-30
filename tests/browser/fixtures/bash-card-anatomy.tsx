/// <reference lib="dom" />
/// <reference types="vite/client" />

// Real-browser fixture for the `!` bash-mode card unification: settled
// (exit 0 + stdout), failed (exit 1 + stderr) and in-flight (Stop action)
// all wear the same ToolCard anatomy as the model's Bash tool card.

import { createRoot } from 'react-dom/client'
import { MessageList } from '../../../src/components/MessageList'
import { toTranscriptItem } from '../../../src/session-store/normalize'
import type { SdkMessage } from '../../../src/types'
import '../../../src/styles/index.css'

function bashFrame(uuid: string, xml: string): SdkMessage {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: xml }] },
  } as unknown as SdkMessage
}

const frames = [
  bashFrame('bash-ok', '<bash-input>npm run typecheck</bash-input>\n<bash-exit code="0" />\n<bash-stdout>all green</bash-stdout>'),
  bashFrame('bash-err', '<bash-input>npm test</bash-input>\n<bash-exit code="1" />\n<bash-stderr>1 failed</bash-stderr>'),
  bashFrame('bash-run', '<bash-input>npm run dev</bash-input>'),
  bashFrame('bash-long', '<bash-input>echo one && echo two && echo three && echo four && echo five && echo six && echo seven && echo eight && echo nine && echo ten && echo eleven && echo twelve && echo thirteen && echo fourteen && echo fifteen && echo sixteen && echo seventeen && echo eighteen && echo nineteen && echo twenty</bash-input>\n<bash-exit code="0" />\n<bash-stdout>done</bash-stdout>'),
]

const items = frames.map((f) => toTranscriptItem(f)!)

createRoot(document.getElementById('root')!).render(
  <div className="chat" style={{ width: 860, height: 700, margin: '24px auto' }}>
    <MessageList items={items} working={false} onAbortBash={() => { document.body.dataset.abortCalled = 'true' }} />
  </div>,
)