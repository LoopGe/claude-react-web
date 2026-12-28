// First-party in-process MCP server `automation-tools` — lets the model
// create and manage persistent automations (scheduled prompts) in the calling
// session's workspace. Tool scope is the session's cwd, mirroring opencode's
// project-scoped automation tools. `list` is read-only (permission-broker
// exemption via the registry readOnlyHint); everything else prompts like any
// other MCP tool.

import { z } from 'zod'
import {
  AUTOMATION_HISTORY_MAX,
  type AutomationCompositionSource,
  AutomationNewSessionTarget,
  AutomationPromptTarget,
  AutomationRunRecord,
  AutomationTrigger,
  AutomationUpdateInput,
  AutomationView,
  SessionSpawnSnapshot,
} from '../../shared/automation.js'
import {
  sessionSpawnSnapshotFromSession,
  summarizeTarget,
  summarizeTrigger,
} from '../../shared/automation.js'
import { SDK_PERMISSION_MODES } from '../../shared/permission-modes.js'
import type { AutomationService } from '../automation-service.js'
import { sameCwd } from '../cwd-equality.js'
import { registerHostBuiltinToolServer } from '../tool-servers/builtin-servers.js'
import type { ToolServerRegistry } from '../tool-servers/registry.js'
import type { SessionManager } from '../session-manager.js'
import type { HostBuiltinToolServer } from './types.js'
import { pluginTool } from './plugin-tool.js'
import { guard, json } from './call-result.js'

export const AUTOMATION_TOOLS_SERVER_NAME = 'automation-tools'

const triggerSchema = z.object({
  type: z.enum(['at', 'every', 'cron']).describe('Trigger kind: one-shot "at", fixed interval "every", or 5-field cron "cron".'),
  at: z.string().optional().describe('For type "at": an ISO instant with offset, a wall-clock time "2026-12-22T09:00" in tz, or "in 10 minutes".'),
  every: z.string().optional().describe('For type "every": a duration such as "10 minutes" or "2 hours" (minimum 1 minute).'),
  cron: z.string().optional().describe('For type "cron": a 5-field expression "minute hour day-of-month month day-of-week", e.g. "0 9 * * 1-5".'),
  tz: z.string().optional().describe('Optional IANA timezone, e.g. "Asia/Shanghai". Defaults to the workspace automation zone / local zone.'),
})

function toTrigger(input: z.infer<typeof triggerSchema>): AutomationTrigger {
  if (input.type === 'at') return { type: 'at', at: input.at ?? '', ...(input.tz ? { tz: input.tz } : {}) }
  if (input.type === 'every') return { type: 'every', every: input.every ?? '', ...(input.tz ? { tz: input.tz } : {}) }
  return { type: 'cron', cron: input.cron ?? '', ...(input.tz ? { tz: input.tz } : {}) }
}

const compositionSchema = z.object({
  cwd: z.string().optional().describe('Workspace directory; defaults to the calling session workspace (must match it).'),
  model: z.string().optional().describe('Model id for the new session.'),
  agent: z.string().optional().describe('Main-thread persona (agent preset name).'),
  preset: z.string().optional().describe('Preset to resolve at creation; composition fields win over preset defaults.'),
  profileId: z.string().optional().describe('Profile id to pin the new session to.'),
  permissionMode: z.enum(SDK_PERMISSION_MODES).optional().describe('Permission mode for the new session.'),
  effortLevel: z.string().optional().describe('Reasoning effort level id.'),
  thinking: z
    .union([
      z.object({ type: z.literal('adaptive') }),
      z.object({ type: z.literal('disabled') }),
      z.object({ type: z.literal('enabled'), budgetTokens: z.number().optional() }),
    ])
    .optional()
    .describe('Extended-thinking configuration.'),
  betas: z.array(z.string()).optional().describe('Anthropic beta flags.'),
  fastMode: z.boolean().optional().describe('Enable fast mode on the new session.'),
  taskBudget: z.object({ total: z.number() }).optional().describe('API-side task budget in tokens.'),
  additionalDirectories: z.array(z.string()).optional().describe('Additional accessible directories.'),
  pluginSettings: z
    .record(z.string(), z.record(z.string(), z.union([z.boolean(), z.string()])))
    .optional()
    .describe('Per-session plugin settings keyed by plugin id, then property key.'),
  mcpServerNames: z.array(z.string()).optional().describe('MCP server names for the new session.'),
  enabledPlugins: z.array(z.string()).optional().describe('Plugin subset keys; undefined means all enabled.'),
  firstPartyTools: z
    .record(z.string(), z.union([z.boolean(), z.null()]))
    .optional()
    .describe('Per-first-party-tool enable overrides.'),
})

const newSessionSchema = z.object({
  title: z.string().optional().describe('Title for each created session; defaults to the automation name.'),
  composition: compositionSchema
    .optional()
    .describe('Overrides on top of the calling session composition snapshot.'),
})

export interface AutomationNewSessionInput {
  title?: string
  composition?: Partial<SessionSpawnSnapshot>
}

/** Build an AutomationNewSessionTarget from the calling session's composition
 *  snapshot, overlaid with explicit tool-supplied composition fields. */
export function buildAutomationNewSessionTarget(
  session: AutomationCompositionSource,
  input: AutomationNewSessionInput | undefined,
  workspace: string,
): AutomationNewSessionTarget {
  const base = sessionSpawnSnapshotFromSession(session, workspace) ?? { cwd: workspace }
  const composition: SessionSpawnSnapshot = { ...base }
  for (const [key, value] of Object.entries(input?.composition ?? {})) {
    if (value !== undefined) (composition as unknown as Record<string, unknown>)[key] = value
  }
  if (input?.composition?.cwd !== undefined) composition.cwd = input.composition.cwd
  const title = input?.title?.trim()
  return {
    kind: 'new-session',
    ...(title ? { title } : {}),
    composition,
  }
}

export interface AutomationToolsHost {
  now(): number
  list(cwd: string | null): Promise<AutomationView[]>
  /** Resolve a new-session target against the calling session's composition. */
  newSessionTarget(
    input: AutomationNewSessionInput | undefined,
    ctx: { sessionId: string; cwd: string | null },
  ): AutomationNewSessionTarget
  create(
    input: {
      name: string
      trigger: AutomationTrigger
      prompt: string
      target?: AutomationPromptTarget
      expires?: string
      maxRuns?: number
    },
    ctx: { sessionId: string; cwd: string | null },
  ): Promise<AutomationView>
  update(
    id: string,
    input: AutomationUpdateInput,
    cwd: string | null,
  ): Promise<AutomationView>
  pause(id: string, cwd: string | null): Promise<AutomationView>
  resume(id: string, cwd: string | null): Promise<AutomationView>
  run(id: string, cwd: string | null): Promise<AutomationView>
  listRuns(id: string, cwd: string | null, limit?: number): Promise<AutomationRunRecord[]>
  remove(id: string, cwd: string | null): Promise<void>
}

function summaryLine(view: AutomationView): string {
  const action = view.action
  const parts = [
    `${view.id} "${view.name}": ${summarizeTrigger(view.trigger)} (${view.tz})`,
    view.status,
    view.nextDueAt !== undefined ? `next ${new Date(view.nextDueAt).toISOString()}` : undefined,
    view.expiresAt !== undefined ? `expires ${new Date(view.expiresAt).toISOString()}` : undefined,
    view.maxRuns !== undefined ? `maxRuns ${view.maxRuns}` : undefined,
    `prompt ${summarizeTarget(action.target)}: ${JSON.stringify(action.prompt.slice(0, 80))}`,
    view.lastOutcome !== undefined ? `last ${view.lastOutcome}` : undefined,
    view.lastExecutionStatus !== undefined ? `execution ${view.lastExecutionStatus}` : undefined,
    view.lastDenialCount !== undefined && view.lastDenialCount > 0
      ? `denials ${view.lastDenialCount}`
      : undefined,
    view.lastOutput !== undefined ? `output ${JSON.stringify(view.lastOutput.slice(0, 120))}` : undefined,
  ]
  return parts.filter(Boolean).join(', ')
}

function runSummaryLine(entry: AutomationRunRecord): string {
  const parts = [
    `run ${entry.run} (#${entry.attemptCount})`,
    new Date(entry.startedAt).toISOString(),
    entry.trigger,
    `outcome ${entry.outcome ?? 'pending'}`,
    `execution ${entry.execution}`,
    entry.reasonCode !== undefined ? `reason ${entry.reasonCode}` : undefined,
    entry.sessionId !== undefined ? `session ${entry.sessionId}` : undefined,
    entry.denialCount > 0 ? `denials ${entry.denialCount}` : undefined,
    entry.errorCode !== undefined ? `errorCode ${entry.errorCode}` : undefined,
    entry.denials.length > 0
      ? `denied ${entry.denials
          .map((denial) =>
            [
              denial.kind,
              denial.toolName,
              denial.serverName,
              denial.detail !== undefined ? JSON.stringify(denial.detail.slice(0, 60)) : undefined,
            ]
              .filter(Boolean)
              .join(' '),
          )
          .join('; ')}`
      : undefined,
    entry.reason !== undefined ? `detail ${JSON.stringify(entry.reason.slice(0, 160))}` : undefined,
    entry.errorMessage !== undefined ? `error ${JSON.stringify(entry.errorMessage.slice(0, 160))}` : undefined,
    entry.turnSummary !== undefined ? `summary ${JSON.stringify(entry.turnSummary.slice(0, 160))}` : undefined,
    entry.output !== undefined ? `output ${JSON.stringify(entry.output.slice(0, 120))}` : undefined,
  ]
  return parts.filter(Boolean).join(', ')
}

export function buildAutomationTools(host: AutomationToolsHost) {
  const readOnly = { readOnlyHint: true }

  return [
    pluginTool(
      'list',
      'List this workspace\'s automations with trigger, status, next run time, target and last outcome. Use before update/pause/resume/delete to find automation ids.',
      {},
      async (_args, ctx) =>
        guard(async () => {
          const automations = await host.list(ctx.cwd)
          const now = new Date(host.now()).toISOString()
          return {
            content: [{
              type: 'text',
              text: [`Now: ${now}`, ...(automations.length === 0 ? ['No automations.'] : automations.map(summaryLine))].join('\n'),
            }],
          }
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'create',
      'Create an automation that sends a prompt once at a set time, on an interval, or on a cron schedule. Runs unattended: interactive permission requests are auto-denied during automation turns, so use a suitable session permission mode. Targets the calling session by default, another existing session via targetSessionId, or a new ordinary session each run via newSession (composition defaults to the calling session snapshot). The workspace cwd is bound from the calling session.',
      {
        name: z.string().describe('Short label shown in lists.'),
        trigger: triggerSchema,
        prompt: z.string().describe('The message the target session receives on each run.'),
        targetSessionId: z.string().optional().describe('Target session id (defaults to the calling session). Must be in the same workspace.'),
        newSession: newSessionSchema.optional().describe('Start a new session on each run instead of targeting an existing one.'),
        expires: z.string().optional().describe('When it stops for good: an instant, wall-clock time in tz, or "in 8 hours".'),
        maxRuns: z.number().int().positive().optional().describe('Stop after this many runs (done).'),
      },
      async (args, ctx) =>
        guard(async () => {
          if (args.targetSessionId !== undefined && args.newSession !== undefined) {
            throw new Error('Pass either targetSessionId or newSession, not both')
          }
          const target: AutomationPromptTarget | undefined =
            args.newSession !== undefined
              ? host.newSessionTarget(args.newSession, { sessionId: ctx.sessionId, cwd: ctx.cwd })
              : args.targetSessionId !== undefined
                ? { kind: 'session', sessionId: args.targetSessionId }
                : undefined
          return json(
            await host.create(
              {
                name: args.name,
                trigger: toTrigger(args.trigger),
                prompt: args.prompt,
                ...(target !== undefined ? { target } : {}),
                ...(args.expires !== undefined ? { expires: args.expires } : {}),
                ...(args.maxRuns !== undefined ? { maxRuns: args.maxRuns } : {}),
              },
              { sessionId: ctx.sessionId, cwd: ctx.cwd },
            ),
          )
        }),
    ),
    pluginTool(
      'update',
      'Update an automation in place; omitted fields stay unchanged. Pass prompt to replace the prompt action; pass expires/maxRuns as false to remove them. Change the target with targetSessionId or newSession (requires prompt).',
      {
        id: z.string().describe('Automation id from automation list.'),
        name: z.string().optional().describe('New name.'),
        trigger: triggerSchema.optional().describe('New trigger; replaces the schedule.'),
        prompt: z.string().optional().describe('New prompt text (keeps the existing target unless targetSessionId/newSession is also given).'),
        targetSessionId: z.string().optional().describe('New target session (requires prompt).'),
        newSession: newSessionSchema.optional().describe('New-session target resolved from the calling session composition (requires prompt).'),
        expires: z.union([z.string(), z.literal(false)]).optional().describe('New expiry, or false to remove it.'),
        maxRuns: z.union([z.number().int().positive(), z.literal(false)]).optional().describe('New max run count, or false to remove it.'),
      },
      async (args, ctx) =>
        guard(async () => {
          if (args.targetSessionId !== undefined && args.newSession !== undefined) {
            throw new Error('Pass either targetSessionId or newSession, not both')
          }
          if ((args.targetSessionId !== undefined || args.newSession !== undefined) && args.prompt === undefined) {
            throw new Error('prompt is required when changing the target')
          }
          const target: AutomationPromptTarget | undefined =
            args.newSession !== undefined
              ? host.newSessionTarget(args.newSession, { sessionId: ctx.sessionId, cwd: ctx.cwd })
              : args.targetSessionId !== undefined
                ? { kind: 'session', sessionId: args.targetSessionId }
                : undefined
          const input: AutomationUpdateInput = {
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.trigger !== undefined ? { trigger: toTrigger(args.trigger) } : {}),
            ...(args.prompt !== undefined
              ? {
                  action: {
                    type: 'prompt',
                    prompt: args.prompt,
                    ...(target !== undefined ? { target } : {}),
                  },
                }
              : {}),
            ...(args.expires !== undefined ? { expires: args.expires } : {}),
            ...(args.maxRuns !== undefined ? { maxRuns: args.maxRuns } : {}),
          }
          return json(await host.update(args.id, input, ctx.cwd))
        }),
    ),
    pluginTool(
      'runs',
      'List recent run history for an automation in this workspace (newest first), including delivery outcome, execution status, failure reason, session id and auto-denied interactive requests.',
      {
        id: z.string().describe('Automation id from automation list.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(AUTOMATION_HISTORY_MAX)
          .optional()
          .describe(`How many recent runs to return (1-${AUTOMATION_HISTORY_MAX}, default ${AUTOMATION_HISTORY_MAX}).`),
      },
      async (args, ctx) =>
        guard(async () => {
          const runs = await host.listRuns(args.id, ctx.cwd, args.limit)
          const lines = runs.length === 0 ? ['No runs recorded.'] : runs.map(runSummaryLine)
          return { content: [{ type: 'text', text: lines.join('\n') }] }
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'pause',
      'Pause an automation. It keeps its settings and does not run until resumed.',
      { id: z.string().describe('Automation id from automation list.') },
      async (args, ctx) => guard(async () => json(await host.pause(args.id, ctx.cwd))),
    ),
    pluginTool(
      'resume',
      'Resume a paused automation. A missed one-shot run fires once late; repeating triggers resume at their next slot.',
      { id: z.string().describe('Automation id from automation list.') },
      async (args, ctx) => guard(async () => json(await host.resume(args.id, ctx.cwd))),
    ),
    pluginTool(
      'run',
      'Run an active automation once now without changing its schedule. Fails if it is already running or not active.',
      { id: z.string().describe('Automation id from automation list.') },
      async (args, ctx) => guard(async () => json(await host.run(args.id, ctx.cwd))),
    ),
    pluginTool(
      'delete',
      'Delete an automation for good.',
      { id: z.string().describe('Automation id from automation list.') },
      async (args, ctx) =>
        guard(async () => {
          await host.remove(args.id, ctx.cwd)
          return json({ id: args.id, removed: true })
        }),
    ),
  ]
}

export function createAutomationTools(host: AutomationToolsHost): HostBuiltinToolServer {
  return {
    name: AUTOMATION_TOOLS_SERVER_NAME,
    description: 'Create and manage persistent automations (scheduled prompts) for this workspace',
    // Lazily enabled for a session when it sends /automation (or explicitly
    // via the tool-server settings / global firstPartyTools config).
    defaultEnabled: false,
    requiresCwd: false,
    tools: buildAutomationTools(host) as HostBuiltinToolServer['tools'],
  }
}

export interface AutomationToolServerDeps {
  registry: ToolServerRegistry
  sm: SessionManager
  stateDir: string
  service: AutomationService
}

/** Register `automation-tools` into the host tool registry. Idempotent by
 *  server id (bootstrap may re-enter). */
export function registerAutomationToolServer(deps: AutomationToolServerDeps): boolean {
  const scopedCwd = (cwd: string | null): string => {
    if (!cwd) throw new Error('Automation tools require a session with a workspace directory')
    return cwd
  }
  const owned = async (id: string, cwd: string | null): Promise<AutomationView> => {
    const workspace = scopedCwd(cwd)
    const view = deps.service.get(id)
    if (!(await sameCwd(view.cwd, workspace))) {
      throw new Error(`Automation ${id} not found in this workspace`)
    }
    return view
  }
  const host: AutomationToolsHost = {
    now: () => deps.service.now(),
    list: (cwd) => deps.service.list({ cwd: scopedCwd(cwd) }),
    newSessionTarget: (input, ctx) => {
      let session
      try {
        session = deps.sm.get(ctx.sessionId)
      } catch {
        throw new Error(`Calling session ${ctx.sessionId} not found`)
      }
      const workspace = scopedCwd(ctx.cwd ?? session.cwd ?? null)
      return buildAutomationNewSessionTarget(session, input, workspace)
    },
    create: (input, ctx) =>
      deps.service.create({
        name: input.name,
        trigger: input.trigger,
        action: {
          type: 'prompt',
          prompt: input.prompt,
          ...(input.target !== undefined ? { target: input.target } : {}),
        },
        cwd: scopedCwd(ctx.cwd),
        creatorSessionId: ctx.sessionId,
        ...(input.expires !== undefined ? { expires: input.expires } : {}),
        ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
      }),
    update: async (id, input, cwd) => {
      await owned(id, cwd)
      return deps.service.update(id, input)
    },
    pause: async (id, cwd) => {
      await owned(id, cwd)
      return deps.service.pause(id)
    },
    resume: async (id, cwd) => {
      await owned(id, cwd)
      return deps.service.resume(id)
    },
    run: async (id, cwd) => {
      await owned(id, cwd)
      return deps.service.runNow(id)
    },
    listRuns: async (id, cwd, limit) => {
      await owned(id, cwd)
      return deps.service.listRuns(id, limit !== undefined ? { limit } : {})
    },
    remove: async (id, cwd) => {
      await owned(id, cwd)
      await deps.service.remove(id)
    },
  }
  return registerHostBuiltinToolServer(
    { registry: deps.registry, sm: deps.sm, stateDir: deps.stateDir },
    createAutomationTools(host),
  )
}
