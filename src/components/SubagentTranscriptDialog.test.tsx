// @vitest-environment jsdom
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SubagentTranscriptDialog } from './SubagentTranscriptDialog'
import { SubagentTranscriptBody } from './SubagentTranscriptBody'
import { sessionStoreRegistry } from '../session-store/registry'
import { subagentStoreId } from '../hooks/useSubagentTranscriptStore'
import { api } from '../hooks/useApi'
import { nativeHistoryCache } from '../../server/providers/native/session-log/cache'
import { NativeSessionLog } from '../../server/providers/native/session-log/log'
import { readNativeSubagentTranscript } from '../../server/providers/native/subagent-transcripts'
import { makeNativePorts } from '../../server/providers/native-host-adapters'

// 不 mock hook 本体——灌真实 store,验证 MessageList 从草稿 store 渲染。
vi.mock('../hooks/useWsHub', () => {
  // One shape, both accessors — MessageList's mention-stat hook reads the
  // optional one; useWsHub keeps its original call-time-identity behavior.
  const shape = () => ({
    addListener: () => () => {},
    addSessionListener: () => () => {},
    subscribe: () => () => {},
    subscribeSubagentTranscript: () => () => {},
  })
  return {
    useWsHub: shape,
    useOptionalWsHub: shape,
    useWsHubStatus: () => 'online',
  }
})
vi.mock('../hooks/useApi', () => ({ api: { get: vi.fn().mockResolvedValue({ messages: [] }) } }))
vi.mock('../hooks/useMcpApps', () => ({
  McpAppsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useMcpAppTool: () => undefined,
}))

// Real Virtuoso needs measured DOM dimensions to pick its visible window —
// jsdom has none (clientHeight 0 → zero rows mounted), so it renders nothing.
// Same approach as MessageList.test.tsx: render every row directly.
vi.mock('react-virtuoso', async () => ({
  Virtuoso: ({ data, itemContent, firstItemIndex = 0 }: {
      data: unknown[]
      itemContent: (index: number, item: unknown) => React.ReactNode
      firstItemIndex?: number
    }) => (
      <div data-testid="virtuoso-mock">
        {data.map((item, i) => (
          <div key={i} data-item-index={i + firstItemIndex}>
            {itemContent(i + firstItemIndex, item)}
          </div>
        ))}
      </div>
    ),
}))

function seedStore(sessionId: string, agentId: string) {
  const store = sessionStoreRegistry.getOrCreate(subagentStoreId(sessionId, agentId))
  store.dispatch({
    type: 'REPLAY_REPLACE',
    permissions: [],
    messages: [
      { type: 'user', uuid: 'u1', restoredFromDisk: true, parent_tool_use_id: null, session_id: sessionId, message: { role: 'user', content: 'review this diff' } },
      { type: 'assistant', uuid: 'a1', restoredFromDisk: true, parent_tool_use_id: null, session_id: sessionId, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git diff' } }] } },
      { type: 'user', uuid: 'u2', restoredFromDisk: true, parent_tool_use_id: null, session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'diff --git a/x b/x' }] } },
    ],
  })
}

describe('SubagentTranscriptDialog', () => {
  it('renders the transcript through MessageList (text + tool card), not the old flat renderer', () => {
    seedStore('s1', 'a1')
    render(<SubagentTranscriptDialog sessionId="s1" agentId="a1" label="code-review agent" onClose={() => {}} />)
    expect(screen.getByText('review this diff')).toBeTruthy()
    // 工具卡:工具名出现(旧渲染器只有 "(non-text turn …)" 占位)
    expect(screen.getByText(/Bash/)).toBeTruthy()
  })

  it('reads only the agent live scope: the parent main draft never leaks into the disk transcript view', () => {
    const sessionId = 'scope-parent'
    const agentId = 'tu-agent'
    const parent = sessionStoreRegistry.getOrCreate(sessionId)
    parent.dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event', uuid: 'm-think', parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'main leak thought' } },
      } as never,
    })
    parent.dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event', uuid: 'm-text', parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'main leak text' } },
      } as never,
    })
    parent.dispatch({ type: 'LIVE_TURN_FLUSH' })
    seedStore(sessionId, agentId)

    const { container } = render(
      <SubagentTranscriptBody
        sessionId={sessionId}
        agentId={agentId}
        subagent={{ toolUseId: agentId, label: 'agent', status: 'running', isAsync: true, toolCount: 0 }}
      />,
    )
    expect(screen.getByText('review this diff')).toBeTruthy()
    expect(container.textContent).not.toContain('main leak thought')
    expect(container.textContent).not.toContain('main leak text')

    // The agent's own scope draft DOES render in this view.
    act(() => {
      parent.dispatch({
        type: 'MESSAGE',
        message: {
          type: 'stream_event', uuid: 'a-text', parent_tool_use_id: agentId,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'agent live draft' } },
        } as never,
      })
      parent.dispatch({ type: 'LIVE_TURN_FLUSH' })
    })
    expect(container.querySelector(`[data-message-id="agent:${agentId}:draft:1"]`)).toBeTruthy()
    expect(container.textContent).toContain('agent live draft')
  })

  it('hides the portalled dialog with its owning panel', () => {
    render(<SubagentTranscriptDialog sessionId="s1" agentId="hidden" label="hidden agent" visible={false} onClose={() => {}} />)
    expect(screen.queryByText('hidden agent')).toBeNull()
  })

  it('renders actual native reader output through MessageList without mutating cached content', async () => {
    const sessionId = 'native-client-integration'
    const agentId = 'native-agent'
    const stateDir = await mkdtemp(join(tmpdir(), 'native-subagent-dialog-'))
    const log = NativeSessionLog.open({ stateDir, id: sessionId, cwd: '/repo', resume: false })
    const oversized = `native tool result visible\n${'x'.repeat(50_000)}`
    try {
      log.append({
        type: 'assistant', uuid: 'native-origin', session_id: sessionId,
        parent_tool_use_id: null, timestamp: '2026-11-12T01:00:00.000Z',
        message: { role: 'assistant', content: [{
          type: 'tool_use', id: agentId, name: 'Agent',
          input: { description: 'native agent', prompt: 'native prompt visible' },
        }] },
      })
      log.append({
        type: 'subagent/descriptor', toolUseId: agentId, parentToolUseId: null,
        kind: 'agent', toolName: 'Agent', label: 'native agent', depth: 1,
        profile: null, timestamp: '2026-11-12T01:00:01.000Z',
      })
      log.append({
        type: 'assistant', uuid: 'native-assistant', session_id: sessionId,
        parent_tool_use_id: agentId, timestamp: '2026-11-12T01:01:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'native assistant visible' }] },
      })
      log.append({
        type: 'assistant', uuid: 'native-tool-call', session_id: sessionId,
        parent_tool_use_id: agentId, timestamp: '2026-11-12T01:02:00.000Z',
        message: { role: 'assistant', content: [{
          type: 'tool_use', id: 'native-tool', name: 'Bash', input: { command: 'git diff' },
        }] },
      })
      log.append({
        type: 'user', uuid: 'native-result', session_id: sessionId,
        parent_tool_use_id: agentId, timestamp: '2026-11-12T01:03:00.000Z',
        message: { role: 'user', content: [{
          type: 'tool_result', tool_use_id: 'native-tool', content: oversized,
        }] },
      })
      await log.flush()

      const messages = await readNativeSubagentTranscript(stateDir, sessionId, agentId, makeNativePorts().transcript)
      expect(messages.map((frame) => (frame as { uuid?: unknown }).uuid)).toEqual([
        `native-subagent-prompt:${agentId}`,
        'native-assistant',
        'native-tool-call',
        'native-result',
      ])
      const cachedLine = (await nativeHistoryCache.load(stateDir, sessionId))
        ?.lines.find((line) => line.uuid === 'native-result')
      const cachedContent = (cachedLine as unknown as {
        message: { content: Array<{ content: unknown }> }
      }).message.content[0].content
      expect(cachedContent === oversized).toBe(true)

      const store = sessionStoreRegistry.getOrCreate(subagentStoreId(sessionId, agentId))
      store.dispatch({ type: 'REPLAY_REPLACE', permissions: [], messages: messages as never })
      render(<SubagentTranscriptDialog sessionId={sessionId} agentId={agentId} label="native agent" onClose={() => {}} />)

      expect(screen.getByText('native prompt visible')).toBeTruthy()
      expect(screen.getByText('native assistant visible')).toBeTruthy()
      expect(screen.getByText(/Bash/)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '1 tool call: Bash git diff' }))
      const card = document.querySelector('.tool-card-bash') as HTMLElement
      expect(card).not.toBeNull()
      expect(card.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(card)
      expect(card.getAttribute('aria-expanded')).toBe('true')
      expect(card.querySelector('.tool-card-result .tool-input')?.textContent).toContain('native tool result visible')
    } finally {
      await log.close()
      nativeHistoryCache.invalidate(sessionId)
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('renders a notification-only result in the disk transcript body', () => {
    seedStore('s1', 'notification')
    render(
      <SubagentTranscriptBody
        sessionId="s1"
        agentId="notification"
        subagent={{
          toolUseId: 'tu-notification',
          label: 'background agent',
          status: 'done',
          isAsync: true,
          toolCount: 0,
          resultOrigin: 'notification',
          result: { content: 'notification-only answer', isError: false },
        }}
      />,
    )
    expect(screen.getByText('notification-only answer')).toBeTruthy()
  })

  it('does not duplicate a result already present in disk assistant rows', () => {
    const store = sessionStoreRegistry.getOrCreate(subagentStoreId('s1', 'disk-reply'))
    store.dispatch({
      type: 'REPLAY_REPLACE',
      permissions: [],
      messages: [
        { type: 'assistant', uuid: 'disk-final', restoredFromDisk: true, parent_tool_use_id: null, session_id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } },
      ],
    })
    render(
      <SubagentTranscriptBody
        sessionId="s1"
        agentId="disk-reply"
        subagent={{
          toolUseId: 'tu-disk-reply',
          label: 'background agent',
          status: 'done',
          isAsync: true,
          toolCount: 0,
          resultOrigin: 'notification',
          result: { content: 'final answer', isError: false },
        }}
      />,
    )
    expect(screen.getAllByText('final answer')).toHaveLength(1)
  })

  it('shows paged-result failures instead of hiding them behind an older indexed result', async () => {
    seedStore('paged-error', 'task-error')
    const sessionStore = sessionStoreRegistry.getOrCreate('paged-error')
    sessionStore.dispatch({
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 'task-error', toolUseId: 'tu-error', description: 'background work', status: 'completed',
        isBackgrounded: true, updatedAt: 10, endedAt: 10,
        resultRef: {
          totalChars: 20_000, hasResult: true, isError: false, projection: 'partial',
          resultVersion: 1,
        },
      }],
    })
    vi.mocked(api.get).mockImplementation((path) => path.includes('/result?')
      ? Promise.reject(new Error('result unavailable'))
      : Promise.resolve({ messages: [] }))
    render(
      <SubagentTranscriptBody
        sessionId="paged-error"
        agentId="task-error"
        subagent={{
          toolUseId: 'tu-error', label: 'background work', status: 'done', isAsync: true, toolCount: 0,
          endedAt: 5, resultOrigin: 'notification', result: { content: 'old indexed output', isError: false },
        }}
      />,
    )
    await waitFor(() => expect(screen.getByText(/result unavailable/)).toBeTruthy())
    expect(screen.queryByText('old indexed output')).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('keeps a readable task result available when the transcript fails to load', async () => {
    const sessionStore = sessionStoreRegistry.getOrCreate('result-without-transcript')
    sessionStore.dispatch({
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 'task-readable', toolUseId: 'tu-readable', description: 'background work', status: 'completed',
        isBackgrounded: true, updatedAt: 10, endedAt: 10,
        resultRef: {
          totalChars: 20_000, hasResult: true, isError: false, projection: 'partial',
          resultVersion: 1,
        },
      }],
    })
    const scratch = sessionStoreRegistry.getOrCreate(subagentStoreId('result-without-transcript', 'task-readable'))
    scratch.dispatch({ type: 'ERROR', message: 'transcript missing' })
    vi.mocked(api.get).mockResolvedValue({
      available: true, taskId: 'task-readable', updatedAt: 10, resultVersion: 1,
      offset: 0, totalChars: 20_000, result: 'readable page', nextOffset: 20_000, hasMore: false,
    })
    render(<SubagentTranscriptBody sessionId="result-without-transcript" agentId="task-readable" />)
    await waitFor(() => expect(screen.getByText('readable page')).toBeTruthy())
    expect(screen.getByText(/Failed to load transcript: transcript missing/)).toBeTruthy()
  })

  it('uses the session task record to restore a dialog result', () => {
    seedStore('tasks-dialog', 'task-1')
    const sessionStore = sessionStoreRegistry.getOrCreate('tasks-dialog')
    sessionStore.dispatch({
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 'task-1', toolUseId: 'tu-task', description: 'background work', status: 'completed',
        isBackgrounded: true, result: 'dialog notification answer', updatedAt: 9_000, endedAt: 9_000,
      }],
    })
    render(<SubagentTranscriptDialog sessionId="tasks-dialog" agentId="task-1" label="background work" onClose={() => {}} />)
    expect(screen.getByText('dialog notification answer')).toBeTruthy()
  })

  it('uses a late task result when the indexed record stayed resultless', () => {
    seedStore('dismissed-dialog', 'task-late')
    const sessionStore = sessionStoreRegistry.getOrCreate('dismissed-dialog')
    sessionStore.dispatch({
      type: 'REPLAY_REPLACE',
      permissions: [],
      messages: [{
        type: 'assistant', uuid: 'agent-start', parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-late', name: 'Agent', input: { description: 'background work', prompt: 'work' } }] },
      }],
    })
    sessionStore.dispatch({ type: 'DISMISS_SUBAGENT', toolUseId: 'tu-late' })
    sessionStore.dispatch({
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 'task-late', toolUseId: 'tu-late', description: 'background work', status: 'completed',
        isBackgrounded: true, result: 'late task output', updatedAt: 9_000, endedAt: 9_000,
      }],
    })
    render(<SubagentTranscriptDialog sessionId="dismissed-dialog" agentId="task-late" label="background work" onClose={() => {}} />)
    expect(screen.getByText('late task output')).toBeTruthy()
  })

  it('shows the empty state for a transcript-less agent (only after the REST bootstrap lands)', async () => {
    render(<SubagentTranscriptDialog sessionId="s1" agentId="empty" label="idle" onClose={() => {}} />)
    // expectHistory gate: nothing (no empty state, no error) before replayReady.
    expect(screen.queryByText(/No transcript on disk/)).toBeNull()
    await waitFor(() => expect(screen.getByText(/No transcript on disk/)).toBeTruthy())
  })

  it('does not flash the empty state while the REST bootstrap is still pending', () => {
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(() => {}))
    render(<SubagentTranscriptDialog sessionId="s1" agentId="pending" label="loading" onClose={() => {}} />)
    expect(screen.queryByText(/No transcript on disk/)).toBeNull()
    expect(screen.queryByText(/Failed to load transcript/)).toBeNull()
  })

  it('shows content over a stale store error (scratch-store error is sticky, data wins)', () => {
    const store = sessionStoreRegistry.getOrCreate(subagentStoreId('s1', 'err'))
    store.dispatch({ type: 'ERROR', message: 'boom' })
    seedStore('s1', 'err')
    render(<SubagentTranscriptDialog sessionId="s1" agentId="err" label="recovered" onClose={() => {}} />)
    expect(screen.getByText('review this diff')).toBeTruthy()
    expect(screen.queryByText(/Failed to load transcript/)).toBeNull()
  })

  it('never mirrors the parent session main draft into the disk transcript view', async () => {
    // The scratch-store rows are the subagent's own conversation, and the
    // view reads only the explicit `agent:<toolUseId>` live scope. Parent
    // main-scope deltas must not paint a draft card here.
    seedStore('s1', 'live')
    const liveStore = sessionStoreRegistry.getOrCreate('s1')
    render(
      <SubagentTranscriptDialog sessionId="s1" agentId="live" label="live" onClose={() => {}} />,
    )
    await act(async () => {
      liveStore.dispatch({ type: 'MESSAGE', message: { type: 'stream_event', uuid: 'i0', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } } as never })
      liveStore.dispatch({ type: 'MESSAGE', message: { type: 'stream_event', uuid: 'i1', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'parent main draft' } } } as never })
      await new Promise((r) => setTimeout(r, 150))
    })
    expect(document.body.querySelector('.draft-body')).toBeNull()
    expect(document.body.textContent).not.toContain('parent main draft')
  })
})
