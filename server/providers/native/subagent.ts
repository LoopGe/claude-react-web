// server/providers/native/subagent.ts
import type { AgentStoreReadSurface } from './agent-lookup.js'
import { runTurn, type LoopDeps, type NativeLoopFrame, type PersistedToolResult } from './loop.js'
import type { CanonicalEvent } from './canonical.js'
import type { FrameContext } from './vocabulary/frame-context.js'
import type { NativeTaskManager } from './task-manager.js'
import type { ToolDef } from './tools/types.js'
import type { EffortLevel } from './anthropic-stream.js'
import type { NativeStreamRequest } from './wire/protocol.js'
import { SubagentProgress } from './subagent-progress.js'
import { profileFromDefinition, type NativeAgentProfile } from './agent-profile.js'
import { filterToolsForProfile } from './agent-tools.js'
import type { NativeSkillView } from './skills.js'
import type { NativeProjectionOptions } from './attachment-projection.js'
import type { NativeSandboxExecution } from './sandbox-types.js'
import type { PermissionEvidence } from '../../../shared/sandbox-escalation.js'
import { isValidNativeMaxTurns } from './session-log/format.js'
import type { SessionEvent } from './vocabulary/session-event.js'
import type { RequestMessage } from './vocabulary/message.js'
import type { HookDecision, HookEvent } from './hooks/types.js'
import type { HookDispatchContext } from './hooks/engine.js'
import { SUBMIT_PLAN_TOOL_NAME } from '../../../shared/interactive-tools.js'
import { PRESENT_TOOL_NAME } from '../../../shared/present.js'
import {
  EXPLORE_AGENT_INSTRUCTION,
  EXPLORE_AGENT_NAME,
  filterExploreTools,
} from './explore.js'
import {
  attachStructuredRuntime,
  STRUCTURED_OUTPUT_GUIDANCE,
  type StructuredAttachment,
} from './structured.js'

/** Everything the Agent tool needs from the session that owns it. All fields
 *  are read at call time (except frameCtx, which is the session's frame
 *  context). */
export interface AgentToolDeps {
  cwd: string
  /** LIVE getter: containment roots beyond the nested run's cwd (the user's
   *  additional working directories). The auto-memory store is deliberately
   *  absent — memory upkeep is a main-thread concern. */
  extraRoots?: () => { write: readonly string[]; read: readonly string[] } | undefined
  /** Team write-scope guard inherited by nested Agent/Task runs so a member
   *  cannot bypass enforced writeScopes through a nested run. */
  assertWriteAllowed?: (targetPath: string) => Promise<void>
  /** Live process-sandbox factory. The nested runner hands it its OWN narrower
   *  roots, so a subagent can never widen the parent's policy. Absent = no
   *  sandbox (off / bypassPermissions). */
  sandbox?: (input: { cwd: string; extraRoots?: { write: readonly string[]; read: readonly string[] } }) => NativeSandboxExecution | undefined
  /** LIVE getter: a later `setModel` on the session must move the Agent's
   *  fallback, not leave it at the spawn-time model. */
  model: () => string
  /** LIVE getter: the model ids this session's profile advertises. An explicit
   *  `model` override must name one; an empty list disables the check (there is
   *  no declared set to validate against). */
  availableModels: () => readonly string[]
  /** LIVE getter: an agent without an effort override inherits the parent's
   *  current effective effort, captured when this nested run starts. */
  effortLevel: () => EffortLevel | undefined
  /** LIVE getter: an agent without a permission override inherits the parent's
   *  current effective mode, captured when this nested run starts. */
  permissionMode: () => string
  /** LIVE getter: the subagent system prompt (no skill listing; the scoped
   *  catalog arrives as an ephemeral sourced message). */
  system: () => string
  frameCtx: FrameContext
  /** LIVE getter: the session's builtins plus its current MCP/first-party
   *  defs. Read per call so a mid-session MCP change is honoured. */
  tools: () => ToolDef[]
  /** LIVE getter for ownership metadata paired with the current full snapshot. */
  mcpToolServers: () => ReadonlyMap<string, { name: string }>
  /** A scoped view over the parent's shared discovery cache. */
  skillView(policy?: readonly string[] | 'all'): NativeSkillView
  /** Nested runs never retain the parent view's stateful Skill tool instance. */
  skillToolFor(view: NativeSkillView): ToolDef
  tasks: NativeTaskManager
  /** The session's nested-stream seam. The request is the neutral
   *  NativeStreamRequest: `thinking`/`outputFormat` are per-request overrides,
   *  `appendMessages`/`maxTokens` are the fork overrides — absent → session
   *  defaults. */
  streamFor(
    req: NativeStreamRequest,
    opts?: { suppressRetryFrames?: boolean; effortLevel?: () => EffortLevel | undefined; supportsRestart?: boolean },
  ): AsyncIterable<CanonicalEvent>
  requestPermission(
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
    signal: AbortSignal,
    permissionMode?: string,
    evidence?: PermissionEvidence,
  ): ReturnType<LoopDeps['requestPermission']>
  /** The session's persist+push path. The neutral frame carries no envelope
   *  identity, so the nested runner forwards its sidechain parent explicitly;
   *  the session projects the frame to SDK with that parent. */
  emit(frame: NativeLoopFrame, parentToolUseId: string | null): void
  /** Canonical nested result persistence; parentage is explicit because the
   * shared session log also persists main-thread results. */
  persistToolResult(result: PersistedToolResult, parentToolUseId: string | null): void
  /** Workspace-instruction context for a nested run: reconciles against the
   *  nested run's own history (a fresh history receives the baseline; later
   *  rounds receive deltas after touches). Absent = no instruction context. */
  instructionContext?: (history: readonly RequestMessage[]) => Promise<RequestMessage[]>
  /** Skill-catalog context for a nested run: reconciles the scoped catalog
   *  view against the nested run's own history (a fresh history receives the
   *  initial catalog; later rounds stay quiet unless it changes). Ephemeral
   *  in-memory only — never appended to the main log. Absent = no catalog. */
  skillCatalogContext?: (
    view: NativeSkillView,
    history: readonly RequestMessage[],
  ) => Promise<RequestMessage[]>
  /** Touch bubbling: successful first-party file-tool paths report to the
   *  owning session's instruction controller. */
  onToolTouch?: (path: string) => void
  attachmentProjection: NativeProjectionOptions
  /** Durable catalog identity as a NEUTRAL v3 `subagent/descriptor` event (the
   *  log assigns `seq`). Descriptors deliberately bypass emit and model history;
   *  a nested request may start only after this append resolves. */
  appendDescriptor(
    input: Omit<SessionEvent<'subagent/descriptor'>, 'seq'>,
  ): Promise<SessionEvent<'subagent/descriptor'>>
  /** Agent definitions `subagent_type` resolves against — the session's merged
   *  read-only lookup (user store + qualified plugin agents). Structural so the
   *  concrete user store and the PluginAgentLookup both satisfy it. */
  agentStore?: AgentStoreReadSurface
  /** Hook decision point for the subagent lifecycle seams: SubagentStart at
   *  descriptor append, SubagentStop at the final report. Absent = no hook
   *  engine wired. The runner stamps the sidechain parent (the spawning
   *  tool_use id) on every dispatch so hook activity attributes to this
   *  subagent, never the main thread. */
  dispatchHook?: (
    event: HookEvent,
    input: Record<string, unknown>,
    ctx: HookDispatchContext,
  ) => Promise<HookDecision>
}

/** Forced-continuation bound for the SubagentStop seam, mirroring the Stop
 *  seam's cap (RS §5): an always-blocking hook must not loop the subagent
 *  forever. The count increments on EVERY forced continuation (exit-2 block OR
 *  additionalContext); the subagent ends with a warning when it exceeds the
 *  cap. */
const SUBAGENT_STOP_BLOCK_CAP = 8

/** The subagent's final report: the last non-empty assistant text. */
function lastReport(assistantTexts: readonly string[]): string {
  for (let i = assistantTexts.length - 1; i >= 0; i--) {
    if (assistantTexts[i].trim()) return assistantTexts[i]
  }
  return ''
}

interface AgentToolInput {
  description: string
  prompt: unknown
  subagent_type?: unknown
  model?: string
  /** The caller's output contract: when present, the nested run must finish by
   *  calling StructuredOutput with arguments matching this schema, and the
   *  captured value (not the last assistant text) becomes this tool's result.
   *  Model-emitted, so a non-object value reaches the attach-time scan, which
   *  rejects it loudly. */
  outputSchema?: Record<string, unknown>
  /** Opt-in backgrounding: true detaches the run at launch (the tool_result
   *  is the TaskOutput launch acknowledgement). Absent/false keeps the
   *  foreground contract — the tool_result IS the subagent's final report. */
  run_in_background?: boolean
}

/** Shared Agent/Task guidance. The provider registers only `tool:Agent`; nested
 *  runs omit that section because both delegation tools are removed. */
export const AGENT_GUIDANCE =
  "Delegate self-contained subtasks to a subagent via Agent when it saves context; the result is the subagent's final report."

/** Tools whose interactive surface belongs to the parent turn. A nested run
 *  must not submit plans for review or open a user-question dialog, and its
 *  prompt must not advertise either. One predicate filters both the nested
 *  tool snapshot and the subagent prompt so the two cannot drift. */
export const MAIN_THREAD_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  SUBMIT_PLAN_TOOL_NAME,
  PRESENT_TOOL_NAME,
])

export function stripMainThreadOnlyTools(tools: readonly ToolDef[]): ToolDef[] {
  return tools.filter((tool) => !MAIN_THREAD_ONLY_TOOL_NAMES.has(tool.name))
}

/** The instruction used when no custom agent is named. */
const DEFAULT_AGENT_INSTRUCTION =
  'You are a subagent working independently inside the session working directory. ' +
  'Complete the task with the available tools and reply with a concise final report: ' +
  'what you did, what you found, and anything the parent agent must know.'

export function createAgentTool(deps: AgentToolDeps, toolName: 'Agent' | 'Task' = 'Agent'): ToolDef {
  return {
    name: toolName,
    description:
      'Delegate a self-contained subtask to a subagent that works in its own context with the same tools and permissions, then returns a concise final report.',
    guidance: AGENT_GUIDANCE,
    promptOrder: 80,
    isConcurrencySafe: () => true,
    schema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Short description of the subtask.' },
        prompt: { type: 'string', description: 'The full task for the subagent to complete.' },
        subagent_type: {
          type: 'string',
          description: 'Agent definition to run as. Defaults to general-purpose.',
        },
        model: {
          type: 'string',
          description:
            "Model override for the subagent. Omit to inherit the agent definition's model or " +
            'the session model; an explicit value must name a model available to this session.',
        },
        outputSchema: {
          type: 'object',
          description:
            'Optional JSON Schema for the subagent result. When set, the subagent must finish by ' +
            'calling StructuredOutput with arguments matching this schema, and that captured value ' +
            '(as JSON) becomes this tool result instead of the final text report.',
        },
        run_in_background: {
          type: 'boolean',
          description:
            'Set to true to run the subagent in the background: the call returns immediately with a task id ' +
            'instead of the final report. The subagent then delivers its report through a completion ' +
            'notification, so do not follow it with a sleep loop or a poll. Defaults to false ' +
            '(foreground: this call waits and returns the subagent report).',
        },
      },
      required: ['description', 'prompt'],
    },
    backgroundable: {
      taskType: 'subagent',
      describe: (raw) => {
        const value = (raw as unknown as AgentToolInput).description
        return typeof value === 'string' ? value.trim() : ''
      },
      subagentType: (raw) => {
        const value = (raw as unknown as AgentToolInput).subagent_type
        return typeof value === 'string' && value.trim() ? value.trim() : 'general-purpose'
      },
      shouldBackground: (raw) => (raw as unknown as AgentToolInput).run_in_background === true,
    },
    async run(raw, ctx) {
      const input = raw as unknown as AgentToolInput
      if (!ctx.toolUseId) throw new Error(`${toolName} requires a tool_use id`)
      if (typeof input.prompt !== 'string' || !input.prompt.trim()) {
        return { text: 'prompt is required', isError: true }
      }
      const prompt = input.prompt
      if (input.subagent_type !== undefined && typeof input.subagent_type !== 'string') {
        return { text: `unknown subagent_type: ${String(input.subagent_type)}`, isError: true }
      }
      // The schema declares a string, but a model can still emit a number or
      // blank string. Treat both as absent so the nested run inherits the
      // definition/parent model instead of sending an invalid id to the API.
      const requestedModel =
        typeof input.model === 'string' && input.model.trim() ? input.model : undefined
      if (requestedModel !== undefined) {
        const available = deps.availableModels()
        if (available.length > 0 && !available.includes(requestedModel)) {
          return {
            text:
              `model override "${requestedModel}" is not one of this session's available models ` +
              `(${available.join(', ')}). Omit model to inherit the agent definition's model or the session model.`,
            isError: true,
          }
        }
      }

      const requested = typeof input.subagent_type === 'string' ? input.subagent_type.trim() : ''
      let profile: NativeAgentProfile | undefined
      if (requested === EXPLORE_AGENT_NAME) {
        profile = { name: EXPLORE_AGENT_NAME, instruction: EXPLORE_AGENT_INSTRUCTION }
      } else if (requested && requested !== 'general-purpose') {
        const def = deps.agentStore?.get(requested)
        if (!def || !def.enabled) {
          return { text: `unknown subagent_type: ${requested}`, isError: true }
        }
        try {
          profile = profileFromDefinition(def)
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }

      if (profile?.maxTurns !== undefined && !isValidNativeMaxTurns(profile.maxTurns)) {
        return { text: 'maxTurns must be a positive integer', isError: true }
      }

      // The hook matcher target for both subagent events (RS §3 `qZe`): the
      // resolved agent type, with the same fallback the task roster uses.
      const agentType = requested || 'general-purpose'

      // The caller's output contract, attached BEFORE any durable append or
      // stream. An unsupported or malformed schema throws here (a caller/wiring
      // error no corrected arguments can satisfy); the loop surfaces the throw
      // as an error tool result naming the construct — never a retry instruction.
      const structured: StructuredAttachment | undefined = input.outputSchema !== undefined
        ? attachStructuredRuntime(input.outputSchema)
        : undefined

      const instruction = profile?.instruction ?? DEFAULT_AGENT_INSTRUCTION
      const skillView = deps.skillView(profile?.skills)
      // The finish demand reads LAST (after the instruction), independent of any
      // MCP guidance ordering in the inherited system — promptOrder alone cannot
      // guarantee that once MCP tools are connected.
      const nestedSystem = structured
        ? `${deps.system()}\n\n${instruction}\n\n${STRUCTURED_OUTPUT_GUIDANCE}`
        : `${deps.system()}\n\n${instruction}`
      // Depth is capped at one by construction. Replace the stateful Skill
      // instance BEFORE filtering so the scoped view and allow/deny/MCP policy
      // both apply to the complete current nested snapshot.
      const profileTools = filterToolsForProfile(
        deps.tools()
          .filter((tool) => tool.name !== 'Agent' && tool.name !== 'Task')
          .map((tool) => tool.name === 'Skill' ? deps.skillToolFor(skillView) : tool),
        profile ?? {},
        deps.mcpToolServers(),
      )
      const filteredTools = requested === EXPLORE_AGENT_NAME
        ? filterExploreTools(profileTools)
        : profileTools
      // Plan review and user questions belong to the main thread: there is
      // exactly one human interface, on the parent turn. A subagent must not
      // enter the session's plan phase or open a question dialog that bypasses
      // its parent. Stripping the whole main-thread-only set is the strongest
      // form of that rule — a call can never reach the broker.
      const interactionFilteredTools = stripMainThreadOnlyTools(filteredTools)
      // The terminal capture tool is the run's contract, not a profile tool: it
      // rides AFTER allow/deny/MCP/Explore filtering so the subagent can always
      // finish, whatever tool subset the profile selected.
      const nestedTools = structured ? [...interactionFilteredTools, structured.tool] : interactionFilteredTools
      const nestedModel = requestedModel ?? profile?.model ?? deps.model()
      const nestedEffort = profile?.effort ?? deps.effortLevel()
      const nestedPermissionMode = profile?.permissionMode ?? deps.permissionMode()
      const nestedCtx: FrameContext = { ...deps.frameCtx, parentToolUseId: ctx.toolUseId }

      if (ctx.signal.aborted) return { text: 'aborted', isError: true }

      // Observe assistant text for the result; every frame still goes through
      // the session's own emit (parentage is stamped by nestedCtx).
      const assistantTexts: string[] = []
      // The nested model history survives a SubagentStop forced continuation:
      // the next runTurn appends to the SAME history (the Stop seam's
      // continuation shape, one level up).
      const nestedHistory: RequestMessage[] = []
      // Live task-panel progress for this run: observes the nested frames in
      // the emit interceptor below, ticks on the CLI cadence while the run is
      // in flight, and stops in the finally.
      const progress = new SubagentProgress({
        taskId: ctx.toolUseId,
        toolUseId: ctx.toolUseId,
        description: typeof input.description === 'string' ? input.description.trim() : '',
        subagentType: agentType,
        emit: deps.emit,
        parentToolUseId: nestedCtx.parentToolUseId ?? null,
        signal: ctx.signal,
      })
      const turnDeps: LoopDeps = {
        // supportsRestart mirrors the main turn: a subagent round dropped
        // mid-stream is re-requested + replayed (shared runTurn rewinds it).
        // suppressRetryFrames keeps its backoff off the main-thread pill, but
        // the retry still happens.
        stream: (req) => deps.streamFor(req, {
          suppressRetryFrames: true,
          effortLevel: () => nestedEffort,
          supportsRestart: true,
        }),
        tools: nestedTools,
        maxTurns: profile?.maxTurns,
        tasks: deps.tasks,
        cwd: deps.cwd,
        // The nested runner owns its ToolContext, so it must receive the
        // session's extra roots explicitly — without this a subagent could not
        // touch a directory the user added via --add-dir even though the same
        // tool call from the main thread is allowed.
        extraRoots: deps.extraRoots,
        sandbox: deps.sandbox,
        ...(deps.assertWriteAllowed ? { assertWriteAllowed: deps.assertWriteAllowed } : {}),
        requestPermission: async (toolName, toolInput, toolUseId, signal, evidence) => {
          // Terminal guard: once a value is captured the run is complete, so
          // every further nested tool call is denied without consulting the
          // broker (the StructuredOutput tool also blocks a second capture).
          if (structured?.isClosed()) {
            return {
              allowed: false,
              input: toolInput,
              message: 'Structured output already recorded: the run is complete, so this tool call is not executed.',
            }
          }
          return deps.requestPermission(toolName, toolInput, toolUseId, signal, nestedPermissionMode, evidence)
        },
        emit: (frame) => {
          progress.observe(frame)
          if ('type' in frame && frame.type === 'assistant-frame') {
            const content = frame.message.content
            assistantTexts.push(content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join(''))
          }
          deps.emit(frame, nestedCtx.parentToolUseId ?? null)
        },
        persistToolResult: (result) => deps.persistToolResult(result, nestedCtx.parentToolUseId ?? null),
        system: nestedSystem,
        ...(deps.instructionContext
          ? { drainInstructionContext: () => deps.instructionContext!(nestedHistory) }
          : {}),
        ...(deps.skillCatalogContext
          ? { drainSkillCatalogContext: () => deps.skillCatalogContext!(skillView, nestedHistory) }
          : {}),
        ...(deps.onToolTouch ? { onToolTouch: deps.onToolTouch } : {}),
        emitResult: false,
        // The nested tool loop now reaches the session's hook engine: session
        // hooks apply inside a subagent (as they do in the CLI), stamped with
        // this run's agent identity and sidechain parent. The main-thread Stop
        // hook is suppressed — the Agent runner dispatches SubagentStop after
        // runTurn returns.
        agent: { id: ctx.toolUseId, type: agentType },
        suppressStopHook: true,
        ...(deps.dispatchHook
          ? {
              dispatchHook: (event, input, hookCtx) => deps.dispatchHook!(event, input, {
                ...hookCtx,
                parentToolUseId: ctx.toolUseId,
                transcript: nestedHistory,
                ...(profile?.hooks ? { agentHooks: profile.hooks } : {}),
              }),
            }
          : {}),
      }
      let turn: Awaited<ReturnType<typeof runTurn>>
      try {
        const description = typeof input.description === 'string' ? input.description.trim() : ''
        // Neutral v3 descriptor: the identity rides `data`, the envelope `time`
        // is the ms-epoch of the ISO `data.timestamp` (the same pairing the
        // lossless v1/v2→v3 migration produces), and the sidechain parent is the
        // data fact (the descriptor envelope carries no parent axis).
        const timestamp = new Date().toISOString()
        await deps.appendDescriptor({
          type: 'subagent/descriptor',
          time: Date.parse(timestamp),
          data: {
            toolUseId: ctx.toolUseId,
            parentToolUseId: deps.frameCtx.parentToolUseId ?? null,
            kind: 'agent',
            toolName,
            label: description || requested || 'Subagent',
            depth: 1,
            // Hooks are runtime scope, not part of the durable descriptor:
            // the session-log parser's profile schema has no hooks slot and
            // the config already lives on the agent definition.
            profile: profile
              ? structuredClone({ ...profile, hooks: undefined })
              : null,
            timestamp,
          },
        })
        if (ctx.signal.aborted) return { text: 'aborted', isError: true }
        // SubagentStart seam (RS §3/§9): fires once the descriptor is durable,
        // BEFORE the nested run starts. No conversation context exists yet
        // (RS §12.2: prompt/agent hooks report a non-blocking availability
        // error); additionalContext routes INTO the subagent prompt. Exit-2
        // stderr is user-only on this event — the hook activity record surfaces
        // it; a block never prevents the launch.
        const startContext: string[] = []
        if (deps.dispatchHook) {
          const startDecision = await deps.dispatchHook('SubagentStart', {
            session_id: deps.frameCtx.sessionId,
            cwd: deps.cwd,
            hook_event_name: 'SubagentStart',
            agent_id: ctx.toolUseId,
            agent_type: agentType,
          }, { signal: ctx.signal, hasContext: false, parentToolUseId: ctx.toolUseId })
          for (const context of startDecision.additionalContext) {
            if (context.trim() !== '') startContext.push(context)
          }
        }
        // The dispatch awaited hook subprocesses; re-check the abort before
        // the nested request starts.
        if (ctx.signal.aborted) return { text: 'aborted', isError: true }
        const initialMessages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
        if (startContext.length > 0) {
          initialMessages.push({ role: 'user', content: [{ type: 'text', text: startContext.join('\n') }] })
        }
        // The cadence covers the whole nested run, including any SubagentStop
        // forced continuations below; the finally stops it once the run ends.
        progress.start()
        turn = await runTurn(turnDeps, nestedCtx, nestedHistory, initialMessages, nestedModel, ctx.signal)
        if (ctx.signal.aborted) return { text: 'aborted', isError: true }
        // SubagentStop seam (RS §3/§9): dispatch at the final report, BEFORE
        // the report is handed back as the parent's tool_result. Exit-2 /
        // decision block feeds the stderr to the subagent and forces another
        // nested turn; additionalContext is the non-error continuation channel
        // (same capped path). stop_hook_active marks a forced continuation on
        // the next dispatch, exactly as the Stop seam does one level up.
        let stopHookActive = false
        let stopBlockCount = 0
        while (deps.dispatchHook && !ctx.signal.aborted) {
          const stopDecision = await deps.dispatchHook('SubagentStop', {
            session_id: deps.frameCtx.sessionId,
            cwd: deps.cwd,
            hook_event_name: 'SubagentStop',
            stop_hook_active: stopHookActive,
            agent_id: ctx.toolUseId,
            agent_type: agentType,
            last_assistant_message: lastReport(assistantTexts),
          }, {
            signal: ctx.signal,
            hasContext: true,
            parentToolUseId: ctx.toolUseId,
            transcript: nestedHistory,
            ...(profile?.hooks ? { agentHooks: profile.hooks } : {}),
          })
          // continue:false overrides exit-2 (RS §2.3); a maxTurns-capped turn
          // ends regardless (the Stop seam's maxTurns precedence).
          if (turn.isError || stopDecision.continue === false) break
          const feedback: string[] = []
          if (stopDecision.action === 'block') {
            const reason = stopDecision.block?.reason ?? ''
            // exit-2 with empty stderr is a real hook shape; the continuation
            // still happens, with a factual marker so the message is never empty.
            feedback.push(reason.trim() !== '' ? reason : 'SubagentStop hook blocked the subagent from stopping.')
          }
          for (const context of stopDecision.additionalContext) {
            if (context.trim() !== '') feedback.push(context)
          }
          if (feedback.length === 0) break
          stopBlockCount++
          stopHookActive = true
          if (stopBlockCount > SUBAGENT_STOP_BLOCK_CAP) {
            deps.emit({
              type: 'informational',
              text: `A hook blocked the subagent from stopping ${stopBlockCount} consecutive times — overriding and ending the subagent. `
                + "For SubagentStop hooks, check stop_hook_active in the input and return success while it's true.",
              sessionId: deps.frameCtx.sessionId,
              uuid: deps.frameCtx.uuid(),
              parentToolUseId: nestedCtx.parentToolUseId ?? null,
            }, nestedCtx.parentToolUseId ?? null)
            break
          }
          nestedHistory.push({ role: 'user', content: [{ type: 'text', text: feedback.join('\n') }] })
          turn = await runTurn(turnDeps, nestedCtx, nestedHistory, [], nestedModel, ctx.signal)
          if (ctx.signal.aborted) return { text: 'aborted', isError: true }
        }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      } finally {
        progress.stop()
        // A foreground child ends with its parent; a detached child reaches this
        // only when its own task ends. Neither may clear another history's reads.
        deps.attachmentProjection.preparedPdfs?.clearHistory(nestedCtx.parentToolUseId ?? 'main')
        deps.attachmentProjection.preparedImages?.clearHistory(nestedCtx.parentToolUseId ?? 'main')
      }

      // A scripted or in-flight stream may ignore the signal, so the abort is
      // checked again before the report is handed back as a tool_result.
      if (ctx.signal.aborted) return { text: 'aborted', isError: true }

      const finalReport = lastReport(assistantTexts)
      if (structured) {
        const captured = structured.captured()
        // The captured value IS the result the parent continuation reads,
        // projected as JSON text (native ToolOutcome has no structured field).
        // A valid capture stands even if the run later hit its turn cap.
        if (captured) return { text: JSON.stringify(captured.value) }
        // No capture: the run failed its output contract — a failure, not a
        // silent text success. The partial report rides along for the parent.
        const failure = turn.isError
          ? `max turns reached (${turn.numTurns})`
          : 'subagent ended without calling StructuredOutput'
        return { text: finalReport ? `${failure}\n\n${finalReport}` : failure, isError: true }
      }
      if (turn.isError) {
        const cutoff = `max turns reached (${turn.numTurns})`
        return { text: finalReport ? `${cutoff}\n\n${finalReport}` : cutoff, isError: true }
      }
      return { text: finalReport || '(no output)' }
    },
  }
}
