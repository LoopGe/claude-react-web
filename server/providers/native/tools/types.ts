// server/providers/native/tools/types.ts
import type { NativeFileAttachment } from '../../../../shared/attachment-types.js'
import type { TaskOutputChannel } from '../../../../shared/task-output.js'
import type { FileBlock, ImageRefBlock, TextBlock } from '../vocabulary/types.js'
import type { NativeSandboxExecution } from '../sandbox-types.js'
import type { SandboxEscalationGrant } from '../../../../shared/sandbox-escalation.js'

export class ToolInputError extends Error {}

/** Map a stat failure onto a tool error: a missing target is the model's input
 *  error, everything else keeps the OS message (EACCES, ELOOP, ENOTDIR, ...). */
export function statError(err: unknown, missingMessage: string): ToolInputError {
  const e = err as NodeJS.ErrnoException
  return new ToolInputError(e.code === 'ENOENT' ? missingMessage : e.message)
}

export interface ToolContext {
  cwd: string
  signal: AbortSignal
  /** Actual model-history partition: `main` or the spawning Agent tool-use id.
   * Used by tools whose allocations must not cross sidechain boundaries. */
  historyKey?: string
  /** The `tool_use` id of the call being executed. Lets a tool anchor nested
   *  (sidechain) frames to itself. */
  toolUseId?: string
  /** Extra path-containment roots beyond the cwd. Two sources, same
   *  enforcement: the user's additional working directories (SDK
   *  `Options.additionalDirectories` / CLI `--add-dir`) and the auto-memory
   *  store (which lives outside the session working directory). `write`
   *  widens the Write/Edit/NotebookEdit target allowance; `read` widens the
   *  Read / Glob / Grep / LS search-root allowance. They only widen the
   *  allowed set — the Edit/Read realpath escape check still applies to every
   *  root. Absent means cwd-only containment. */
  extraRoots?: { write: readonly string[]; read: readonly string[] }
  /** Live output tap for a backgroundable tool's child pipes (shell /
   *  monitor). The task manager keeps a bounded per-run ring behind it so a
   *  Tasks panel can watch the command while it runs. Best-effort and
   *  synchronous: a tool must never await (or fail on) a viewer. */
  onOutput?: (channel: TaskOutputChannel, chunk: Uint8Array) => void
  /** Foreground-deadline promotion (backgroundable shell tools): when the
   *  foreground wait budget expires, ask the task manager to move this call to
   *  the background instead of killing it. The manager detaches the record —
   *  resolving the loop with the promotion acknowledgement — while the child
   *  keeps running and its real completion arrives as a task notification.
   *  Returns true when the run is now backgrounded (newly promoted, or already
   *  detached — no deadline then applies); false when no background record can
   *  hold it (a direct run outside the manager, or a settled call) and the tool
   *  must enforce its own deadline kill. */
  promoteToBackground?: (timeoutMs: number) => boolean
  /** Process-sandbox execution for this call. Undefined = off (or
   *  bypassPermissions): spawn the raw argv. A defined execution rewrites the
   *  argv/env through confine(); a rejection fails the tool closed. */
  sandbox?: NativeSandboxExecution
  /** One-shot sandbox escalation grant for this call, set only after the user
   *  approved an escalation request. Process tools see `sandbox` undefined;
   *  file tools widen their path fence for this call only. Absent for every
   *  unapproved call; tools never read escalation fields from their input. */
  sandboxEscalation?: SandboxEscalationGrant
  /** Team write-scope guard (Write/Edit/NotebookEdit only). MUST be called
   *  with the FINAL canonical target path after the tool resolves and fences
   *  it — it deliberately still runs when sandboxEscalation skipped root
   *  containment. Members' nested Agent/Task runs inherit the same guard. */
  assertWriteAllowed?: (targetPath: string) => Promise<void>
}

/** A neutral file occurrence in a tool result: a vocabulary FileBlock whose
 *  attachment keeps the FULL resolved registry facts (path / mediaType /
 *  modelForm) — a structural superset of the public FileAttachmentRef — so the
 *  wire adapter can still project it to handle text or a PDF document on every
 *  later API round. */
export interface ToolFileBlock extends FileBlock {
  attachment: NativeFileAttachment
}

export interface ToolOutcome {
  /** Text-only UI summary. Structured content, when present, is the canonical
   * model/log result and normally starts with the same summary TextBlock. */
  text: string
  /** Neutral vocabulary content — text blocks plus file / image occurrences.
   *  The loop wraps it into createToolResultMessage unchanged; no SDK
   *  tool_result shape is built here. */
  content?: Array<TextBlock | ToolFileBlock | ImageRefBlock>
  isError?: boolean
  /** Process exit code, when the tool ran one (Bash). Omitted where no code
   *  exists: a timeout, an abort, or a spawn failure. The prose result keeps
   *  its `[exit code: N]` line — this field is the structured twin the task
   *  record / notification frame / output pane's header read, so nothing has
   *  to parse that prose back out. */
  exitCode?: number
}

export interface ToolDef<In = Record<string, unknown>> {
  name: string
  description: string
  /** One DSH-style guidance sentence registered as a prompt section. */
  guidance: string
  promptOrder: number
  schema: Record<string, unknown>
  /** Explicit tool-level read-only metadata; absent is always false. */
  readOnlyHint?: boolean
  /** Scheduling mode for a batch of calls from one assistant message (DSH
   *  `isConcurrencySafe`): only an explicit `true` may overlap with sibling
   *  calls; absent, non-true, or a throw is exclusive (fail-closed). The loop
   *  re-reads this before every start and treats an exclusive call as an
   *  ordering barrier. `input` is the model's parsed arguments, read BEFORE
   *  hooks and approval (policy never changes scheduling). */
  isConcurrencySafe?(input: In): boolean
  /** True when this tool's child process runs under the host sandbox.
   *  The loop resolves a policy ONLY for these tools (not for Read/Agent).
   *  Windows: Git Bash/MSYS cannot run under the ACL restricted token (S0),
   *  so Bash/Monitor are NOT sandboxed there; PowerShell is. POSIX: Bash and
   *  Monitor are sandboxed once a backend exists. */
  sandboxed?: boolean
  /** Declares which boundary one-shot sandbox escalation protects for this
   *  tool: `command` (a confined process tool) or `operation` (a write-fence
   *  file tool). Absent = the tool cannot be escalated. Tool definitions wrap
   *  their schema with `withSandboxEscalationSchema` when they set this. */
  sandboxEscalation?: 'command' | 'operation'
  backgroundable?: {
    taskType: 'shell' | 'subagent' | 'monitor'
    describe(input: In): string
    subagentType?(input: In): string | undefined
    /** Model-initiated backgrounding: when true, the loop detaches the call
     *  immediately after launch (the tool_result is the TaskOutput launch
     *  acknowledgement, not the run's output). Absent = host-detach only. */
    shouldBackground?(input: In): boolean
    /** The detach acknowledgement text, for a tool whose CLIENT surface parses
     *  it (Monitor: MonitorBar reads the task id out of the CLI's
     *  "Monitor started (task <id>, …)" sentence). Omitted = the manager's
     *  `genericLaunchAcknowledgement`, which carries the same "the completion
     *  notification comes to you — do not poll" contract. Called after
     *  `validate`, before `run`. */
    launchAcknowledgement?(input: In, taskId: string): string
  }
  /** Optional pre-execution input validation. The loop calls this BEFORE
   *  registering a backgroundable task or running the tool, so malformed input
   *  throws ToolInputError as a clean error tool result — never a backgrounded
   *  record whose describe()/completion would read undefined fields. */
  validate?(input: In): void
  run(input: In, ctx: ToolContext): Promise<ToolOutcome>
}
