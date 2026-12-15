// server/providers/native/subagent-progress.ts
//
// Per-subagent live progress tracker (native task-panel parity, design §B).
// Observes the nested run's frames and emits neutral `task/progress` on a
// ~30 s cadence with the mechanical facts: the usage triple + lastToolName.
//
// NEUTRAL CORE: imports only the vocabulary and sibling core types, plus the
// generic metrics counter. No SDK, no host adapter, no host-domain services
// (the neutrality + host-free pins cover it).
import type { OperationalFrame } from './vocabulary/live-frame.js'
import type { NativeLoopFrame } from './loop.js'
import { metrics } from '../../metrics.js'

/** The CLI's progress cadence (sdk.d.ts:2121). */
export const PROGRESS_INTERVAL_MS = 30_000

export interface SubagentProgressDeps {
  taskId: string
  toolUseId: string
  description: string
  subagentType?: string
  emit: (frame: OperationalFrame, parentToolUseId: string | null) => void
  parentToolUseId: string | null
  /** The subagent's run signal: its abort stops further emission. */
  signal: AbortSignal
}

export class SubagentProgress {
  private readonly deps: SubagentProgressDeps
  private toolUses = 0
  private lastToolName: string | undefined
  private totalTokens = 0
  private startedAt = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(deps: SubagentProgressDeps) {
    this.deps = deps
  }

  /** Fold one nested-run frame into the mechanical counters. Only assistant
   *  frames carry material (tool calls / usage); everything else passes
   *  through untouched. */
  observe(frame: NativeLoopFrame): void {
    if (!('type' in frame) || frame.type !== 'assistant-frame') return
    for (const block of frame.message.content) {
      if (block.type === 'tool-call') {
        this.toolUses++
        this.lastToolName = block.name
      }
    }
    const usage = frame.usage
    this.totalTokens += usage.inputTokens + usage.outputTokens
      + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  }

  /** Arm the cadence. The timer is unref'd so it never holds the process. */
  start(): void {
    this.startedAt = Date.now()
    this.timer = setInterval(() => {
      if (this.deps.signal.aborted) return
      this.emitProgress()
    }, PROGRESS_INTERVAL_MS)
    this.timer.unref()
  }

  /** Clear the timer. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Emit one `task/progress` frame. Envelope-less (task frames carry no
   *  session identity); `time` is the ms-epoch fact the host reads as
   *  receivedAt. */
  private emitProgress(): void {
    metrics.count('native_task_progress_total', { outcome: 'mechanical' })
    const now = Date.now()
    this.deps.emit({
      type: 'task/progress',
      taskId: this.deps.taskId,
      toolUseId: this.deps.toolUseId,
      description: this.deps.description,
      ...(this.deps.subagentType !== undefined ? { subagentType: this.deps.subagentType } : {}),
      usage: {
        totalTokens: this.totalTokens,
        toolUses: this.toolUses,
        durationMs: now - this.startedAt,
      },
      ...(this.lastToolName !== undefined ? { lastToolName: this.lastToolName } : {}),
      time: now,
    }, this.deps.parentToolUseId)
  }
}
