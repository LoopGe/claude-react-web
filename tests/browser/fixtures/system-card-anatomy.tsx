/// <reference lib="dom" />
/// <reference types="vite/client" />

// Real-browser fixture for the system-card ToolCard unification: the
// synthetic-user fallback, local_command_output and memory_recall all
// render through the shared ToolCard chrome (no legacy .msg-header shell).

import { createRoot } from 'react-dom/client'
import { MessageList } from '../../../src/components/MessageList'
import { toTranscriptItem } from '../../../src/session-store/normalize'
import type { SdkMessage } from '../../../src/types'
import '../../../src/styles/index.css'

const frames = [
  {
    type: 'user',
    uuid: 'sys-peer',
    parent_tool_use_id: null,
    origin: { kind: 'peer', from: 'agent-2' },
    message: { role: 'user', content: [{ type: 'text', text: 'handoff from peer' }] },
  },
  {
    type: 'system',
    uuid: 'sys-cmd',
    subtype: 'local_command_output',
    content: 'Total cost: **$0.02**\n\n- tokens: 12k',
  },
  {
    type: 'system',
    uuid: 'sys-mem',
    subtype: 'memory_recall',
    mode: 'select',
    memories: [
      { path: '/home/u/.claude/projects/x/memory/prefs.md', scope: 'personal', content: 'Likes **dark** mode' },
      { path: 'C:\\mem\\coding-style.md', scope: 'project' },
    ],
  },
] as unknown as SdkMessage[]

const items = frames.map((f) => toTranscriptItem(f)!)

createRoot(document.getElementById('root')!).render(
  <div className="chat" style={{ width: 860, height: 700, margin: '24px auto' }}>
    <MessageList items={items} working={false} />
  </div>,
)