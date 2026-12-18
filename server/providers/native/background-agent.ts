// server/providers/native/background-agent.ts
//
// Generic background nested-agent runner used by the memory provider (dream
// consolidation) and future plugin-initiated runs. Mirrors the old dream run:
// append the durable subagent descriptor first, register as a foreground
// subagent, background it immediately, and settle with the turn outcome.

import { createLogger } from '../../log.js'
import { runTurn, type LoopDeps, type TurnStats } from './loop.js'
import type { TokenUsage } from './vocabulary/types.js'
import type { FrameContext } from './vocabulary/frame-context.js'
import type { ToolOutcome } from './tools/types.js'
import { filterToolsForProfile } from './agent-tools.js'
import type { RequestMessage } from './vocabulary/message.js'
import type { AgentToolDeps } from './subagent.js'

const log = createLogger('native-background-agent')

export type BackgroundAgentDeps = Pick<
  AgentToolDeps,
  | 'cwd' | 'frameCtx' | 'tasks' | 'tools' | 'permissionMode' | 'effortLevel'
  | 'streamFor' | 'requestPermission' | 'emit' | 'persistToolResult'
  | 'attachmentProjection' | 'appendDescriptor'
>

export interface BackgroundAgentInput {
  prompt: string
  /** Complete nested system prompt (base + optional section + environment). */
  system: string
  /** Tool-name allowlist (e.g. ['Read','Write','Edit']). */
  tools: readonly string[]
  extraRoots?: { read?: readonly string[]; write?: readonly string[] }
  model: string
  label: string
  subagentType?: string
  silentCompletion?: boolean
  signal: AbortSignal
  recordUsage?: (model: string, usage: TokenUsage, calls: number) => void
}

export interface BackgroundAgentHandle {
  runId: string
  settled: Promise<{ isError: boolean; text: string }>
}

export async function launchBackgroundAgentRun(
  deps: BackgroundAgentDeps,
  input: BackgroundAgentInput,
): Promise<BackgroundAgentHandle> {
  const prefix = input.subagentType ?? 'plugin'
  const toolUseId = `${prefix}-${deps.frameCtx.uuid()}`
  const nestedCtx: FrameContext = { ...deps.frameCtx, parentToolUseId: toolUseId }
  const nestedPermissionMode = deps.permissionMode()
  const nestedEffort = deps.effortLevel()
  const nestedTools = filterToolsForProfile(
    deps.tools(),
    { tools: [...input.tools], disallowedTools: [], mcpServers: [] },
    new Map(),
  )
  const initialMessages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }]
  const nestedHistory: RequestMessage[] = []

  const timestamp = new Date().toISOString()
  await deps.appendDescriptor({
    type: 'subagent/descriptor',
    time: Date.parse(timestamp),
    data: {
      toolUseId,
      parentToolUseId: null,
      kind: 'agent',
      toolName: 'Agent',
      label: input.label,
      depth: 1,
      profile: null,
      timestamp,
    },
  })

  const stats: TurnStats = {
    startedAt: Date.now(),
    rounds: 0,
    phase: 'streaming',
    usage: { inputTokens: 0, outputTokens: 0 },
  }
  const writeRoots = [...(input.extraRoots?.write ?? [])]
  const readRoots = [...(input.extraRoots?.read ?? [])]

  const turnDeps: LoopDeps = {
    turnStats: stats,
    stream: (req) => deps.streamFor(req, {
      suppressRetryFrames: true,
      effortLevel: () => nestedEffort,
    }),
    tools: nestedTools,
    tasks: deps.tasks,
    cwd: deps.cwd,
    extraRoots: () => ({ write: writeRoots, read: readRoots }),
    requestPermission: (toolName, toolInput, id, signal, evidence) =>
      deps.requestPermission(toolName, toolInput, id, signal, nestedPermissionMode, evidence),
    emit: (frame) => deps.emit(frame, toolUseId),
    persistToolResult: (result) => deps.persistToolResult(result, toolUseId),
    system: input.system,
    emitResult: false,
  }

  let execution!: Promise<ToolOutcome>
  const execute = (signal: AbortSignal): Promise<ToolOutcome> => {
    execution = (async () => {
      try {
        const turn = await runTurn(turnDeps, nestedCtx, nestedHistory, initialMessages, input.model, signal)
        if (signal.aborted) return { text: 'aborted', isError: true }
        if (turn.isError) return { text: turn.finalText || `max turns reached (${turn.numTurns})`, isError: true }
        return { text: turn.finalText || '(no output)' }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      } finally {
        if (stats.rounds > 0 || stats.usage.inputTokens > 0 || stats.usage.outputTokens > 0) {
          input.recordUsage?.(input.model, stats.usage, Math.max(1, stats.rounds))
        }
        deps.attachmentProjection.preparedPdfs?.clearHistory(toolUseId)
        deps.attachmentProjection.preparedImages?.clearHistory(toolUseId)
      }
    })()
    return execution
  }

  deps.tasks.runForeground({
    toolUseId,
    taskType: 'subagent',
    description: input.label,
    subagentType: input.subagentType ?? 'plugin',
    silentCompletion: input.silentCompletion ?? true,
  }, execute, input.signal)
  deps.tasks.background(toolUseId)
  log.debug(`[${deps.frameCtx.sessionId}] background agent started: ${toolUseId}`)

  return {
    runId: toolUseId,
    settled: execution.then((outcome) => ({ isError: outcome.isError === true, text: outcome.text })),
  }
}
