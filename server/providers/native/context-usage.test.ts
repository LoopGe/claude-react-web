import { describe, expect, it } from 'vitest'
import { buildContextUsage, promptTokensOf, type ContextFixedPart, type ContextToolDefInput } from './context-usage.js'
import { brandString } from './vocabulary/brand.js'
import type { ContentBlock, TokenUsage } from './vocabulary/types.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import { estimateBlocks, estimateText, ROLE_OVERHEAD } from './estimate.js'
import { classifyToolCall } from './context-usage-classify.js'
import type { ContextBucketId } from '../../../shared/context-usage.js'
import { activeEpochEntries } from './session-log/replay.js'

const msgId = (id: string) => brandString<'MessageId'>(id)
const callId = (id: string) => brandString<'ToolCallId'>(id)
const TIME = 1

const user = (seq: number, text: string, opts: { uuid?: string; source?: unknown } = {}): NativeSessionEvent => ({
  type: 'user/message',
  seq,
  time: TIME,
  parentToolUseId: null,
  data: {
    role: 'user',
    id: msgId(opts.uuid ?? `u${seq}`),
    content: [{ type: 'text', text }],
    source: (opts.source ?? { kind: 'user' }) as never,
  },
})

const userBlocks = (seq: number, blocks: ContentBlock[], uuid = `u${seq}`): NativeSessionEvent => ({
  type: 'user/message',
  seq,
  time: TIME,
  parentToolUseId: null,
  data: {
    role: 'user',
    id: msgId(uuid),
    content: blocks,
    source: { kind: 'user' },
  },
})

const assistant = (
  seq: number,
  blocks: ContentBlock[],
  usage?: TokenUsage,
  model = 'test-model',
): NativeSessionEvent => ({
  type: 'assistant/message',
  seq,
  time: TIME,
  parentToolUseId: null,
  data: {
    message: {
      role: 'assistant',
      id: msgId(`a${seq}`),
      content: blocks,
      source: { kind: 'model', provider: 'anthropic', model },
    },
    stream: [],
    ...(usage ? { usage } : {}),
  },
})

const toolResult = (
  seq: number,
  call: string,
  text: string,
  uuid = `r${seq}`,
): NativeSessionEvent => ({
  type: 'tool/result',
  seq,
  time: TIME,
  parentToolUseId: null,
  data: {
    message: {
      role: 'tool',
      id: msgId(uuid),
      content: [{ type: 'text', text }],
      source: { kind: 'tool', callId: callId(call) },
      toolCallId: callId(call),
    },
  },
})

const compact = (seq: number, text: string, context = 'CTX', recent?: string): NativeSessionEvent => ({
  type: 'session/compact',
  seq,
  time: TIME,
  data: { text, context, uuid: `c${seq}`, timestamp: 't', ...(recent ? { recent } : {}) },
})

const text = (value: string): ContentBlock => ({ type: 'text', text: value })
const reasoning = (value: string): ContentBlock => ({ type: 'reasoning', text: value })
const toolCall = (id: string, name: string, args: Record<string, unknown>): ContentBlock => ({
  type: 'tool-call',
  id: callId(id),
  name,
  arguments: JSON.stringify(args),
})

const USAGE = (input: number, output = 10, extra: Partial<TokenUsage> = {}): TokenUsage => ({
  inputTokens: input,
  outputTokens: output,
  ...extra,
})

function build(
  events: readonly NativeSessionEvent[],
  overrides: {
    systemParts?: ContextFixedPart[]
    tools?: ContextToolDefInput[]
    mcpToolNames?: ReadonlySet<string>
    limit?: number
  } = {},
) {
  return buildContextUsage({
    events,
    systemParts: overrides.systemParts ?? [],
    tools: overrides.tools ?? [],
    mcpToolNames: overrides.mcpToolNames ?? new Set<string>(),
    window: { limit: overrides.limit ?? 100_000, model: 'test-model' },
  })
}

const bucket = (buckets: ReturnType<typeof build>['detail']['buckets'], id: ContextBucketId) =>
  buckets.find((entry) => entry.id === id)

describe('context-usage accounting', () => {
  describe('classifyToolCall', () => {
    it('maps native tool names into buckets and extracts target labels', () => {
      const none = new Set<string>()
      expect(classifyToolCall('Read', '{"file_path":"src/a.ts"}', none)).toMatchObject({
        bucket: 'files',
        label: 'src/a.ts',
        toolName: 'Read',
      })
      expect(classifyToolCall('Bash', '{"command":"git status"}', none)).toMatchObject({
        bucket: 'shell',
        label: 'git status',
      })
      expect(classifyToolCall('team_spawn', '{"name":"worker"}', none).bucket).toBe('agents')
      expect(classifyToolCall('Agent', '{"description":"audit"}', none).bucket).toBe('agents')
      expect(classifyToolCall('WebSearch', '{"query":"vitest"}', none)).toMatchObject({
        bucket: 'other_tools',
        label: 'vitest',
      })
      expect(classifyToolCall('mcp__srv__tool', '{"x":1}', new Set(['mcp__srv__tool']))).toMatchObject({
        bucket: 'other_tools',
        isMcp: true,
      })
    })
  })

  it('attributes setup buckets before any measured step (estimated mode)', () => {
    const systemParts: ContextFixedPart[] = [
      { id: 'base', label: 'Base harness prompt', labelKey: 'contextItem.basePrompt', source: 'core/system', bucket: 'baseline', text: 'BASE PROMPT' },
      { id: 'memory', label: 'Auto memory', source: 'core/memory', bucket: 'memory', text: 'MEMORY SECTION' },
      {
        id: 'mcp',
        label: 'MCP server instructions',
        source: 'core/mcp-guidance',
        bucket: 'mcp_instructions',
        text: '# MCP Server Instructions\n## demo\nUSE DEMO',
      },
    ]
    const tools: ContextToolDefInput[] = [
      { name: 'Read', description: 'Read a file', schema: { type: 'object' }, mcp: false },
      { name: 'mcp__demo__search', description: 'Search', schema: { type: 'object' }, mcp: true, server: 'demo' },
    ]
    const result = build([], { systemParts, tools })
    const { detail, rawParts } = result

    expect(detail.reconcile.kind).toBe('no_request')
    expect(detail.window.measured).toBe(0)
    expect(detail.steps).toEqual([])
    expect(detail.estimatedTotal).toBeGreaterThan(0)
    expect(bucket(detail.buckets, 'baseline')?.items[0]).toMatchObject({ label: 'Base harness prompt', labelKey: 'contextItem.basePrompt' })
    expect(bucket(detail.buckets, 'memory')).toBeDefined()
    expect(bucket(detail.buckets, 'mcp_instructions')).toBeDefined()
    expect(bucket(detail.buckets, 'tool_catalog')?.items.map((item) => item.label)).toEqual(['Read'])
    expect(bucket(detail.buckets, 'mcp_tools')?.items[0]).toMatchObject({ label: 'mcp__demo__search', hint: 'demo' })
    // Raw index: system parts first, then tools; system text present with label.
    expect(rawParts.map((part) => part.slot)).toEqual(['system', 'system', 'system', 'tools', 'tools'])
    expect(rawParts[0]).toMatchObject({ wire: 'system[0]', category: 'baseline', text: 'BASE PROMPT' })
    expect(rawParts[3]).toMatchObject({ wire: 'tools[Read]', category: 'tool_catalog', title: 'Read' })
  })

  it('builds steps, per-step delta calibration and cache stats', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'hello world'),
      assistant(2, [text('a'.repeat(400))], USAGE(1000, 20)),
      user(3, 'b'.repeat(400)),
      assistant(4, [text('ok')], USAGE(1300, 5)),
    ]
    const { detail } = build(events)
    expect(detail.steps).toHaveLength(2)
    expect(detail.steps[0]).toMatchObject({ seq: 2, prompt: 1000, delta: 1000, input: 1000, output: 20 })
    expect(detail.steps[1]).toMatchObject({ seq: 4, prompt: 1300, delta: 300, input: 1300, output: 5 })
    expect(detail.steps[0]?.primary).toBe('chat')
    expect(detail.window.measured).toBe(1300)
    expect(detail.cache.last).toEqual({ input: 1300, cacheRead: 0, cacheWrite: 0 })
    expect(detail.cache.session).toEqual({ input: 2300, cacheRead: 0, cacheWrite: 0 })
    expect(detail.cache.misses).toBe(1)

    // Second step's pending items (assistant-1 text + user-2 text) were scaled
    // to the measured 300-token delta because the ratio fell in [0.3, 3].
    const chat = bucket(detail.buckets, 'chat')!
    const scaled = chat.items.filter((item) => item.label !== 'hello world')
    expect(scaled).toHaveLength(2)
    expect(scaled.reduce((sum, item) => sum + item.tokens, 0)).toBe(300)
    // estimatedTotal is below measured here -> under with an unattributed residual.
    expect(detail.reconcile.kind).toBe('under')
    expect(detail.unattributedTokens).toBe(1300 - detail.estimatedTotal)
  })

  it('counts cache misses only when a repeated model step reads <50% from cache', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'one'),
      assistant(2, [text('r1')], USAGE(100, 10, { cacheReadTokens: 0 }), 'm'),
      user(3, 'two'),
      assistant(4, [text('r2')], USAGE(20, 10, { cacheReadTokens: 30 }), 'm'),
      user(5, 'three'),
      assistant(6, [text('r3')], USAGE(15, 10, { cacheReadTokens: 5 }), 'm'),
    ]
    const { detail } = build(events)
    expect(detail.steps).toHaveLength(3)
    expect(detail.cache.last).toEqual({ input: 15, cacheRead: 5, cacheWrite: 0 })
    expect(detail.cache.session).toEqual({ input: 135, cacheRead: 35, cacheWrite: 0 })
    expect(detail.cache.misses).toBe(1)
  })

  it('shrinks the reasoning bucket when a provider drops prior thinking (negative delta)', () => {
    const big = 'r'.repeat(1920)
    const events: NativeSessionEvent[] = [
      user(1, 'hi'),
      assistant(2, [reasoning(big)], USAGE(1000, 10)),
      assistant(3, [text('answer')], USAGE(1500, 10)),
      assistant(4, [text('next')], USAGE(1200, 10)),
    ]
    const { detail } = build(events)
    const reasoningBucket = bucket(detail.buckets, 'reasoning')
    expect(reasoningBucket).toBeDefined()
    // Step 2 calibrated reasoning to the 500-token delta; step 3 dropped 300
    // reasoning tokens.
    expect(reasoningBucket!.tokens).toBe(200)
    expect(reasoningBucket!.items[0]?.tokens).toBe(200)
    expect(detail.steps[2]?.delta).toBe(-300)
  })

  it('reconciles under / tolerance / drift / mismatch against the measured prompt', () => {
    const systemParts: ContextFixedPart[] = [
      { id: 'base', label: 'Base', source: 'core/system', bucket: 'baseline', text: 'x'.repeat(4000) },
    ]
    const make = (input: number): NativeSessionEvent[] => [
      user(1, 'question'),
      assistant(2, [text('answer')], USAGE(input, 10)),
    ]
    const base = build(make(1), { systemParts }).detail
    const est = base.estimatedTotal
    expect(est).toBeGreaterThan(1000)

    const under = build(make(est + 100), { systemParts }).detail
    expect(under.reconcile.kind).toBe('under')
    expect(under.unattributedTokens).toBe(100)

    const tolerance = build(make(Math.ceil(est / 1.03)), { systemParts }).detail
    expect(tolerance.reconcile.kind).toBe('tolerance')
    expect(tolerance.reconcile.overPct).toBeLessThanOrEqual(5)
    expect(tolerance.buckets.reduce((sum, b) => sum + b.tokens, 0)).toBe(tolerance.window.measured)

    const drift = build(make(Math.round(est / 1.1)), { systemParts }).detail
    expect(drift.reconcile.kind).toBe('drift')
    expect(drift.reconcile.overPct).toBeGreaterThan(5)

    const mismatch = build(make(Math.round(est / 1.3)), { systemParts }).detail
    expect(mismatch.reconcile.kind).toBe('mismatch')
    // Mismatch keeps unscaled counts.
    expect(mismatch.buckets.every((b) => b.tokens === b.estimatedTokens)).toBe(true)
  })

  it('merges a tool call with its result into one item and keeps raw wire order', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'please read'),
      assistant(2, [toolCall('call1', 'Read', { file_path: 'src/a.ts' })], USAGE(500, 10)),
      toolResult(3, 'call1', 'file-content'),
      assistant(4, [text('done')], USAGE(900, 5)),
    ]
    const { detail, rawParts } = build(events)
    const files = bucket(detail.buckets, 'files')!
    expect(files.items).toHaveLength(1)
    expect(files.items[0]).toMatchObject({
      label: 'src/a.ts',
      hint: 'Read',
      ref: { kind: 'tool', messageId: 'a2', blockIndex: 0, toolCallId: 'call1', toolName: 'Read' },
    })
    expect(files.items[0]!.inTok).toBeGreaterThan(0)
    expect(files.items[0]!.outTok).toBeGreaterThan(0)
    expect(files.items[0]!.tokens).toBe(files.items[0]!.inTok! + files.items[0]!.outTok!)

    const assistantCallPart = rawParts.find((part) => part.role === 'assistant' && part.category === 'files')!
    const toolPart = rawParts.find((part) => part.role === 'tool')!
    expect(assistantCallPart.meta).toBe('Read')
    expect(toolPart.category).toBe('files')
    expect(toolPart.title).toBe('src/a.ts')
    expect(rawParts.indexOf(assistantCallPart)).toBeLessThan(rawParts.indexOf(toolPart))
    // Offsets are cumulative in wire order.
    for (let i = 1; i < rawParts.length; i++) {
      expect(rawParts[i]!.offsetTokens).toBe(rawParts[i - 1]!.offsetTokens + Math.round(rawParts[i - 1]!.tokens))
    }
  })

  it('folds a tool result that arrives after a later step into the committed item and bucket', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'read late'),
      assistant(2, [toolCall('late', 'Read', { file_path: 'src/late.ts' })], USAGE(500, 10)),
      assistant(3, [text('continuing')], USAGE(900, 5)),
      toolResult(4, 'late', 'late-content'),
    ]
    const { detail } = build(events)
    const files = bucket(detail.buckets, 'files')!
    expect(files.items).toHaveLength(1)
    expect(files.items[0]!.outTok).toBeGreaterThan(0)
    expect(files.items[0]!.tokens).toBe(files.items[0]!.inTok! + files.items[0]!.outTok!)
    expect(files.tokens).toBe(files.items[0]!.tokens)
    expect(files.outTok).toBe(files.items[0]!.outTok)
  })

  it('indexes assistant refs against the retained block list (dropped redacted blocks do not shift indices)', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'hi'),
      assistant(2, [
        { type: 'reasoning', text: '', redacted: true, data: '' },
        text('visible answer'),
      ], USAGE(100, 5)),
      user(3, 'next'),
      assistant(4, [text('ok')], USAGE(200, 5)),
    ]
    const { detail } = build(events)
    const chat = bucket(detail.buckets, 'chat')!
    const answer = chat.items.find((item) => item.label.includes('visible answer'))
    expect(answer?.ref).toEqual({ kind: 'part', messageId: 'a2', blockIndex: 0 })
  })

  it('scales item tokens with the reconciled bucket total in tolerance/drift modes', () => {
    const systemParts: ContextFixedPart[] = [
      { id: 'base', label: 'Base', source: 'core/system', bucket: 'baseline', text: 'x'.repeat(4000) },
    ]
    const make = (input: number): NativeSessionEvent[] => [
      user(1, 'question'),
      assistant(2, [text('answer')], USAGE(input, 10)),
    ]
    const est = build(make(1), { systemParts }).detail.estimatedTotal
    const tolerance = build(make(Math.ceil(est / 1.03)), { systemParts }).detail
    expect(tolerance.reconcile.kind).toBe('tolerance')
    expect(tolerance.buckets.every((b) => b.tokens <= b.estimatedTokens)).toBe(true)
    expect(tolerance.buckets.some((b) => b.tokens < b.estimatedTokens)).toBe(true)
    for (const entry of tolerance.buckets) {
      if (entry.count !== entry.items.length || entry.items.length === 0) continue
      const sum = entry.items.reduce((total, item) => total + item.tokens, 0)
      expect(Math.abs(sum - entry.tokens)).toBeLessThanOrEqual(entry.items.length)
    }
  })

  it('classifies shell/agents/other tools and MCP calls', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'go'),
      assistant(2, [
        toolCall('c1', 'Bash', { command: 'ls -la' }),
        toolCall('c2', 'Agent', { description: 'audit code' }),
        toolCall('c3', 'WebFetch', { url: 'https://example.com' }),
        toolCall('c4', 'mcp__srv__do', { q: 'x' }),
      ], USAGE(100, 5)),
      toolResult(3, 'c1', 'out1'),
      toolResult(4, 'c2', 'out2'),
      toolResult(5, 'c3', 'out3'),
      toolResult(6, 'c4', 'out4'),
      assistant(7, [text('done')], USAGE(400, 5)),
    ]
    const { detail } = build(events, { mcpToolNames: new Set(['mcp__srv__do']) })
    expect(bucket(detail.buckets, 'shell')?.items[0]).toMatchObject({ label: 'ls -la', hint: 'Bash' })
    expect(bucket(detail.buckets, 'agents')?.items[0]).toMatchObject({ label: 'audit code', hint: 'Agent' })
    expect(bucket(detail.buckets, 'other_tools')?.items.map((item) => item.hint).sort()).toEqual(['WebFetch', 'mcp__srv__do'])
  })

  it('attributes workspace instructions per file and skill invocations to setup buckets', () => {
    const instructionSource = {
      kind: 'agent-instructions',
      form: 'instructions',
      changes: [{ action: 'set', scope: '.\u0000AGENTS.md', path: 'AGENTS.md', fileScope: 'project', digest: 'd' }],
    }
    const events: NativeSessionEvent[] = [
      user(1, 'Instructions from: AGENTS.md\n\nRULES ONE', { uuid: 'inst', source: instructionSource }),
      {
        type: 'session/skill',
        seq: 2,
        time: TIME,
        data: { name: 'demo', body: 'SKILL BODY', timestamp: 't' },
      },
      user(3, 'please use it'),
      assistant(4, [text('ok')], USAGE(100, 5)),
    ]
    const { detail } = build(events)
    const memory = bucket(detail.buckets, 'memory_files')!
    expect(memory.items[0]).toMatchObject({ label: 'AGENTS.md', hint: 'project', ref: { kind: 'instruction', messageId: 'inst' } })
    const skills = bucket(detail.buckets, 'skills')!
    expect(skills.items[0]).toMatchObject({ label: 'demo', hint: 'invoked', ref: { kind: 'skill', seq: 2 } })
  })

  it('rolls back to the last compaction floor and reports compaction metadata', () => {
    const events: NativeSessionEvent[] = [
      user(1, 'old prompt'),
      assistant(2, [text('old reply')], USAGE(100, 5)),
      compact(3, 'SUMMARY TEXT', 'CONTEXT SNAPSHOT'),
      user(4, 'new prompt'),
      assistant(5, [text('new reply')], USAGE(200, 5)),
    ]
    const { detail, rawParts } = build(events)
    expect(detail.compacted).toBe(true)
    expect(detail.compactionCount).toBe(1)
    expect(detail.steps).toHaveLength(1)
    expect(detail.steps[0]?.prompt).toBe(200)
    const compaction = bucket(detail.buckets, 'compaction')!
    expect(compaction.items.map((item) => item.labelKey)).toEqual([
      'contextItem.compactionContext',
      'contextItem.compactionSummary',
    ])
    const chat = bucket(detail.buckets, 'chat')!
    expect(chat.items.some((item) => item.label === 'new prompt')).toBe(true)
    expect(chat.items.some((item) => item.label.includes('old prompt'))).toBe(false)
    expect(rawParts[0]).toMatchObject({ slot: 'messages', category: 'compaction', role: 'user' })
  })

  it('prices the retained recent-context checkpoint block under the compaction bucket', () => {
    const recent = '<recent-context>\n[User]: kept question\n</recent-context>'
    const events: NativeSessionEvent[] = [
      user(1, 'old prompt'),
      compact(2, 'SUMMARY TEXT', 'CONTEXT SNAPSHOT', recent),
      user(3, 'new prompt'),
    ]
    const { detail, rawParts } = build(events)
    const compaction = bucket(detail.buckets, 'compaction')!
    expect(compaction.items.map((item) => item.labelKey).toSorted()).toEqual([
      'contextItem.compactionContext',
      'contextItem.compactionRecent',
      'contextItem.compactionSummary',
    ])
    expect(compaction.items.find((item) => item.labelKey === 'contextItem.compactionRecent')).toMatchObject({
      label: 'Compaction recent context',
      chars: recent.length,
      ref: { kind: 'compaction', seq: 2, part: 'recent' },
    })
    expect(rawParts.find((part) => part.meta === 'compaction-recent')).toBeDefined()
  })

  it('tracks media metadata and attributes image blocks to the media bucket', () => {
    const image: ContentBlock = {
      type: 'image',
      attachment: {
        id: `sha256:${'a'.repeat(64)}`,
        mediaType: 'image/png',
        bytes: 2048,
        width: 640,
        height: 480,
      },
    }
    const events: NativeSessionEvent[] = [userBlocks(1, [text('look'), image])]
    const { detail } = build(events)
    expect(detail.media).toEqual({
      count: 1,
      bytes: 2048,
      dims: [{ width: 640, height: 480, mime: 'image/png' }],
    })
    const media = bucket(detail.buckets, 'media')!
    expect(media.items[0]).toMatchObject({ label: 'image/png' })
  })

  it('truncates bucket items to top N while keeping count', () => {
    const blocks = Array.from({ length: 5 }, (_, i) => toolCall(`c${i}`, 'Read', { file_path: `f${i}.ts` }))
    const events: NativeSessionEvent[] = [
      user(1, 'read all'),
      assistant(2, blocks, USAGE(100, 5)),
      ...blocks.map((_, i) => toolResult(3 + i, `c${i}`, `content ${i}`)),
      assistant(8, [text('done')], USAGE(500, 5)),
    ]
    const buildWithTop = (topItems: number) =>
      buildContextUsage({
        events,
        systemParts: [],
        tools: [],
        mcpToolNames: new Set(),
        window: { limit: 100_000 },
        topItems,
      }).detail
    const top2 = buildWithTop(2)
    const files = bucket(top2.buckets, 'files')!
    expect(files.count).toBe(5)
    expect(files.items).toHaveLength(2)
    expect(top2.steps.at(-1)?.seq).toBe(8)
  })

  it('activeEpochEntries keeps skill invocation bodies as skill entries', () => {
    const events: NativeSessionEvent[] = [
      {
        type: 'session/skill',
        seq: 1,
        time: TIME,
        data: { name: 'demo', body: 'BODY', timestamp: 't' },
      },
    ]
    const entries = activeEpochEntries(events)
    expect(entries[0]).toMatchObject({ kind: 'skill', name: 'demo', text: 'BODY' })
  })

  it('promptTokensOf sums input and both cache buckets', () => {
    expect(promptTokensOf({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 3 })).toBe(33)
  })

  it('keeps buckets in attributable alignment with the fixed system estimate', () => {
    const systemParts: ContextFixedPart[] = [
      { id: 'base', label: 'Base', source: 'core/system', bucket: 'baseline', text: 'A'.repeat(400) },
    ]
    const { detail } = build([], { systemParts })
    expect(detail.estimatedTotal).toBe(estimateText(systemParts[0]!.text) + ROLE_OVERHEAD)
    expect(estimateBlocks([text('hello')])).toBe(estimateText('hello') + 4)
  })
})
