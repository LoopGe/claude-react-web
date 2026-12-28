// SessionExecController — owns `!` / `!!` local shell execution state.
//
// The controller parks one AbortController per live Session in a WeakMap
// (never persisted), builds the synthetic <bash-*> user message, routes it
// through the turn controller (local ring broadcast vs shared SDK dispatch)
// and aborts the child process on the unload/abort seam. SessionManager keeps
// only the public exec facade and lifecycle wiring.

import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { completeAutomationTurn } from './automation-turn-events.js'
import { HttpError } from './errors.js'
import { execCommand, escapeXml } from './exec.js'
import { createLogger } from './log.js'
import type { SessionTurnController } from './session-turn.js'
import type { Session } from './session-types.js'

const log = createLogger('session')

export interface SessionExecHost {
  getSession(id: string): Session | undefined
  requireRunnable(id: string): Session
  assertTranscriptMutable(id: string): void
  assertRebuildAdmission(id: string): void
  broadcastSessionUpdate(session: Session): void
}

export interface SessionExecDeps {
  turn: Pick<SessionTurnController, 'dispatchUserMessage' | 'pushToSession'>
  host: SessionExecHost
}

export class SessionExecController {
  /** Abort handle for the current in-flight `!`/`!!` exec per live Session.
   *  `!` is serial (the client's sendingRef blocks concurrent commands), so at
   *  most one exec runs per session at a time — no exec-id tracking needed. */
  private readonly active = new WeakMap<Session, AbortController>()

  constructor(private readonly deps: SessionExecDeps) {}

  /** `!` bash mode — run a shell command directly in the session's cwd.
   *
   *  Two sharing modes (Option D):
   *  - `share: false` (`!cmd`) — LOCAL ONLY. The result is broadcast to the
   *    client (so the user sees it in the transcript) but is NOT pushed into
   *    the SDK input queue. Zero model round-trips, zero spurious turns.
   *    The model never sees this command's output. This is the default and
   *    matches `!` mode's design intent: run a command without consuming the
   *    model.
   *  - `share: true` (`!!cmd`) — SHARE WITH MODEL. The result is injected
   *    via dispatchUserMessage so the model sees it on the next turn. This
   *    triggers a real model turn (the model will respond to the command
   *    output), which is the user's explicit intent with `!!`.
   *
   *  Why not inject-then-interrupt (Option C): on slow API backends the
   *  interrupt resolves before the in-flight API request is actually
   *  cancelled, so the spurious turn leaks ~TTFW later. Local-only avoids
   *  the race entirely.
   *
   *  The command runs UNSANDBOXED in the user's shell (pipes/redirects/globs
   *  work). The route-level `confirm` gate is the guardrail, not this method. */
  async execInSession(
    id: string,
    command: string,
    opts: { onProgress?: (line: string) => void; share?: boolean } = {},
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    interrupted: boolean
    truncated: boolean
    message: SDKUserMessage
  }> {
    const s = this.deps.host.requireRunnable(id)
    this.deps.host.assertTranscriptMutable(id)
    // Rebuild-admission fence (Task 5 carried ruling): a `!`/`!!` exec injects a
    // synthetic user frame into the transcript (and `!!` dispatches a turn), so
    // a new exec must not start while a rebuild-pending operation awaits its
    // committed generation. An exec already in flight when admission closed is
    // accepted work — quiesceEligible blocks on it until it settles.
    this.deps.host.assertRebuildAdmission(id)
    const cwd = s.meta.cwd
    if (!cwd) throw new HttpError(400, 'session has no cwd — cannot run a shell command')
    const share = opts.share ?? false
    log.info(`[session ${id}] exec${share ? ' (shared)' : ' (local)'}: ${command.slice(0, 120)}`)
    // Park an AbortController on the session so the /exec/abort route can
    // SIGKILL the child mid-run (the "stop" button on the bash card). Cleared
    // in the finally below. `!` is serial so at most one exec is in flight.
    const controller = new AbortController()
    this.active.set(s, controller)
    let result
    try {
      result = await execCommand(cwd, command, {
        onProgress: opts.onProgress,
        signal: controller.signal,
      })
    } finally {
      if (this.active.get(s) === controller) this.active.delete(s)
    }
    // Build the synthetic user message with <bash-*> tags (mirrors Claude
    // Code's format). <bash-exit> lets the renderer show a status badge
    // without a separate WS channel.
    const exitTag = `<bash-exit code="${result.exitCode ?? -1}"${result.interrupted ? ' interrupted="true"' : ''}${result.truncated ? ' truncated="true"' : ''} />`
    const text =
      `<bash-input>${escapeXml(command)}</bash-input>\n` +
      `${exitTag}\n` +
      `<bash-stdout>${escapeXml(result.stdout)}</bash-stdout>` +
      (result.stderr ? `\n<bash-stderr>${escapeXml(result.stderr)}</bash-stderr>` : '')
    const userMsg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: s.meta.id,
    }
    if (share) {
      // `!!` — inject into the SDK transcript so the model sees the output.
      // This triggers a model turn (intentional — the user asked to share).
      this.deps.turn.dispatchUserMessage(s, userMsg)
    } else {
      // `!` — local only: record in our history ring + broadcast to live
      // subscribers, but NEVER push into the SDK input queue. The model
      // never sees this command; zero spurious turns.
      // Capture BEFORE pushToSession: requireRunnable permits exec mid-turn,
      // and an unconditional reset would wipe a genuinely in-flight SDK
      // turn's working state (WorkingBubble vanishes, phase-gated routes
      // open, health check stops watching the session).
      const wasMidTurn = s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true
      this.deps.turn.pushToSession(s, userMsg)
      // pushToSession marks the session mid-turn (pendingTurns=1, workingSince)
      // expecting an SDK `result` to clear it — but the local path triggers no
      // SDK turn, so no result ever arrives. Reset immediately: a local `!`
      // command is done the moment its output is broadcast, and leaving it
      // working=true would stick the UI (WorkingBubble, header dot) forever
      // and trip the stuck-session health check after the idle timeout. When
      // a real turn was already in flight, leave its state alone — its
      // result stays the authority (and the session SHOULD read working).
      if (!wasMidTurn) {
        s.runtime.turn.pendingTurns = 0
        s.runtime.turn.workingSince = undefined
        s.runtime.turn.turnActive = false
        completeAutomationTurn(s, 'interrupted', {
          error: 'Local command cleared the automation turn state',
        })
        this.deps.host.broadcastSessionUpdate(s)
      }
    }
    return { ...result, message: userMsg }
  }

  /** Force-stop the current in-flight `!`/`!!` command (SIGKILL the child),
   *  like Ctrl+C in a terminal. No-op when no command is running on the
   *  session — mirroring interrupt()'s tolerance for "nothing to stop".
   *  Aborting fires execCommand's onAbort → finish({interrupted:true}); the
   *  still-running execInSession then completes normally and injects the
   *  interrupted result as a <bash-exit interrupted="true"> message, so the
   *  client needs no special handling. */
  abortExec(id: string): void {
    const s = this.deps.host.getSession(id)
    if (s) this.active.get(s)?.abort()
  }

  /** Abort the in-flight exec bound to a teardown session (unload). */
  abortFor(session: Session): void {
    this.active.get(session)?.abort()
  }

  /** True while an exec is parked for this live session. */
  isRunning(session: Session): boolean {
    return this.active.has(session)
  }

  /** Narrow test seam: simulate an in-flight exec on a live session. */
  parkForTest(session: Session): AbortController {
    const controller = new AbortController()
    this.active.set(session, controller)
    return controller
  }

  clearForTest(session: Session): void {
    this.active.delete(session)
  }
}
