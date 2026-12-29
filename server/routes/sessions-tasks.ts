// Session interrupt, background-task and direct-exec routes.
// Extracted from routes/sessions.ts; composed by buildSessionRouter.

import type { Hono } from 'hono'
import type { SessionManager } from '../session-manager.js'
import { safeJson } from './index.js'
import { TASK_RESULT_PAGE_MAX_CHARS } from '../../shared/tasks.js'

export function registerSessionTasksRoutes(app: Hono, sm: SessionManager): void {
  // Interrupt. Optional body { cancelQueued: true } — "stop means stop
  // everything": abort the in-flight turn AND withdraw every queued user
  // message (host input queue drain + SDK interrupt_cancel_queued_v1),
  // removing them from the transcript. Absent body = plain interrupt;
  // queued messages survive and start the next turn. The body is parsed
  // tolerantly (any parse failure → absent) because a BODYLESS POST is a
  // first-class wire shape here: App's Esc fallback, curl one-liners, and
  // stale client bundles all post without a body and must keep interrupting.
  app.post('/sessions/:id/interrupt', async (c) => {
    const body = await c.req.json<{ cancelQueued?: unknown }>().catch(() => ({} as { cancelQueued?: unknown }))
    const cancelQueued = body?.cancelQueued === true
    const cancelled = await sm.interrupt(c.req.param('id'), { cancelQueued })
    return c.json({ ok: true, cancelled })
  })

  // Background in-flight foreground tasks (the CLI's Ctrl+B semantics).
  // Optional `toolUseId` restricts the call to that single task; without it
  // every foreground task (Bash commands and subagents) is backgrounded.
  //
  // A per-task call can report `backgrounded: false` for two very different
  // reasons, and the fallback below must only cover one of them. Proxy
  // backends hand the CLI `call_...` tool_use ids it can't match against its
  // own task registry, so per-task returns false even while the task is
  // genuinely running — the per-card "background" button would otherwise be a
  // no-op on those sessions. We fall back to the whole-turn (Ctrl+B) form,
  // which detaches whatever is foreground: equivalent in the common
  // single-task case, and backgrounds all foreground tasks on a multi-task
  // turn. But a native `toolu_...` id that returns false means the targeted
  // task genuinely isn't running (a stale or just-completed card) — falling
  // back there would detach *unrelated* foreground work the user never asked
  // to background, so only proxy-shaped ids escalate. An error from the
  // per-task call still propagates (never swallowed by the fallback).
  app.post('/sessions/:id/tasks/background', async (c) => {
    const body = await safeJson<{ toolUseId?: string }>(c.req)
    const toolUseId = typeof body.toolUseId === 'string' && body.toolUseId ? body.toolUseId : undefined
    let backgrounded = await sm.backgroundTasks(c.req.param('id'), toolUseId)
    if (toolUseId && !toolUseId.startsWith('toolu_') && !backgrounded) {
      backgrounded = await sm.backgroundTasks(c.req.param('id'))
    }
    return c.json({ ok: true, backgrounded })
  })

  // Stop a running task by id. The SDK emits a task_notification with status
  // 'stopped' afterwards, which folds the task to its terminal state.
  // Bounded task-result pages. The live task map is authoritative;
  // dormant reads use the task-result sidecar without resuming the provider.
  app.get('/sessions/:id/tasks/:taskId/result', async (c) => {
    const offset = Number(c.req.query('offset') ?? '0')
    const limit = Number(c.req.query('limit') ?? String(TASK_RESULT_PAGE_MAX_CHARS))
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return c.json({ error: 'offset must be a non-negative safe integer' }, 400)
    }
    if (!Number.isSafeInteger(limit) || limit < 2) {
      return c.json({ error: 'limit must be a safe integer of at least 2' }, 400)
    }
    const resultVersion = c.req.query('resultVersion')
    if (resultVersion !== undefined && (!Number.isSafeInteger(Number(resultVersion)) || Number(resultVersion) < 0)) {
      return c.json({ error: 'resultVersion must be a non-negative safe integer' }, 400)
    }
    return c.json(await sm.readTaskResult(c.req.param('id'), c.req.param('taskId'), {
      runId: c.req.query('runId'),
      ...(resultVersion !== undefined ? { resultVersion: Number(resultVersion) } : {}),
      offset, limit,
    }))
  })

  // Durable output spool of one background shell/monitor run (Phase 2).
  // Backwards-only paging from the newest retained byte: `before` is an
  // exclusive absolute byte offset on the run's single axis, `bytes` the page
  // budget. A run that never spooled anything answers `available: false`
  // (a foreground command, or an evicted run), never an error.
  app.get('/sessions/:id/tasks/:taskId/output', async (c) => {
    const before = c.req.query('before')
    const bytes = c.req.query('bytes')
    if (before !== undefined && (!Number.isSafeInteger(Number(before)) || Number(before) < 0)) {
      return c.json({ error: 'before must be a non-negative safe integer' }, 400)
    }
    if (bytes !== undefined && (!Number.isSafeInteger(Number(bytes)) || Number(bytes) < 1)) {
      return c.json({ error: 'bytes must be a positive safe integer' }, 400)
    }
    return c.json(await sm.readTaskOutput(c.req.param('id'), c.req.param('taskId'), {
      runId: c.req.query('runId'),
      ...(before !== undefined ? { before: Number(before) } : {}),
      ...(bytes !== undefined ? { bytes: Number(bytes) } : {}),
    }))
  })

  app.post('/sessions/:id/tasks/:taskId/stop', async (c) => {
    await sm.stopTask(c.req.param('id'), c.req.param('taskId'))
    return c.json({ ok: true })
  })


  // `!` bash mode — run a shell command directly in the session's cwd.
  // Requires confirm:true (destructive-verb convention from git write
  // routes). The command runs unsandboxed in the user's shell; the confirm
  // gate is the guardrail. `share:true` (`!!cmd`) injects the result into
  // the SDK transcript so the model sees it (triggers a model turn); the
  // default `share:false` (`!cmd`) is local-only — zero model round-trips.
  app.post('/sessions/:id/exec', async (c) => {
    const body = await safeJson<{ command: string; confirm?: boolean; share?: boolean }>(c.req)
    if (typeof body.command !== 'string' || !body.command.trim()) {
      return c.json({ error: 'command is required' }, 400)
    }
    if (!body.confirm) return c.json({ error: 'confirm:true is required to run a shell command' }, 400)
    // Coerce share to a strict boolean — a truthy non-boolean (e.g. the
    // string "false") must not silently flip to share:true.
    const share = body.share === true
    const result = await sm.execInSession(c.req.param('id'), body.command, { share })
    return c.json(result)
  })

  // Force-stop the current in-flight `!`/`!!` command (SIGKILL the child), like
  // Ctrl+C in a terminal. No `confirm` gate — stopping is a safe operation, not
  // a destructive command execution. No-op when nothing is running.
  app.post('/sessions/:id/exec/abort', (c) => {
    sm.abortExec(c.req.param('id'))
    return c.json({ ok: true })
  })
}
