// Whether a live session has work a host quit would interrupt.
//
// The desktop quit confirmation needs a cheap, synchronous answer. This is
// intentionally broader than "a turn is running": background shell / monitor /
// subagent / workflow tasks can outlive the parent turn, and permission waits,
// queued input, a clear, or a handoff summarize are all user-visible work too.
// Kept pure so the rule is unit-testable without constructing a SessionManager.

/** One live session's quit-relevant facts. */
export interface SessionQuitFacts {
  readonly pendingTurns: number
  readonly turnActive: boolean
  readonly pendingPermissions: number
  readonly queueDepth: number
  readonly clearing: boolean
  readonly handoffActive: boolean
  /** SessionManager.backgroundWorkCount(): non-terminal background shells,
   *  workflows, and backgrounded subagents; foreground work is already
   *  covered by pendingTurns/turnActive. */
  readonly backgroundTasks: number
}

export function sessionInterruptsQuit(facts: SessionQuitFacts): boolean {
  return facts.pendingTurns > 0
    || facts.turnActive
    || facts.pendingPermissions > 0
    || facts.queueDepth > 0
    || facts.clearing
    || facts.handoffActive
    || facts.backgroundTasks > 0
}