/// <reference lib="dom" />
/// <reference types="vite/client" />

// Real-browser fixture for the fused recap card: the compact_boundary
// metadata + the isCompactSummary body render as ONE ToolCard (no divider).

import { createRoot } from 'react-dom/client'
import { MessageList } from '../../../src/components/MessageList'
import { toTranscriptItem } from '../../../src/session-store/normalize'
import type { SdkMessage } from '../../../src/types'
import '../../../src/styles/index.css'

const summary = [
  'This session is being continued from a previous conversation that ran out of context.',
  '',
  'Summary:',
  '1. Primary Request: unify the transcript card anatomy.',
  '2. Key Technical Concepts: ToolCard chrome, pill tiers, ghost buttons.',
  '3. Files and Code Sections: frame-views.tsx, ToolCard.tsx, messages.css.',
  '4. Errors and fixes: the empty-output bash mislabel.',
  '5. Problem Solving: fold attribution by task-id.',
  '6. All user messages: fold monitor events; unify system cards; unify bash.',
  '7. Pending Tasks: recap card polish.',
  '8. Current Work: recap divider + summary card.',
].join('\n')

const frames = [
  {
    type: 'system',
    uuid: 'recap-boundary',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'auto', pre_tokens: 150000, post_tokens: 24000, duration_ms: 3200 },
  },
  {
    type: 'user',
    uuid: 'recap-summary',
    parent_tool_use_id: null,
    isCompactSummary: true,
    message: { role: 'user', content: [{ type: 'text', text: summary }] },
  },
] as unknown as SdkMessage[]

const items = frames.map((f) => toTranscriptItem(f)!)

createRoot(document.getElementById('root')!).render(
  <div className="chat" style={{ width: 860, height: 700, margin: '24px auto' }}>
    <MessageList
      items={items}
      working={false}
      searchQuery={new URLSearchParams(window.location.search).get('q') ?? undefined}
      searchActiveMsgIdx={new URLSearchParams(window.location.search).has('q') ? 1 : undefined}
      searchActiveMatchInItem={0}
    />
  </div>,
)