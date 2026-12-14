// Pure quit-decision copy for the desktop host.
//
// The native dialog itself lives in main.ts; keeping the decision here lets
// the "unknown inspection means warn" rule be unit-tested without Electron.

/** What SessionManager.inspectQuit() reports about work a quit would interrupt. */
export interface DesktopQuitInspection {
  readonly activeTasks: boolean
}

/**
 * Whether quitting must ask the user first.
 * An inspection that failed or missed its deadline is treated as active work:
 * losing a running turn is worse than one extra confirmation.
 */
export function shouldConfirmQuit(inspection: DesktopQuitInspection | 'unknown'): boolean {
  return inspection === 'unknown' || inspection.activeTasks
}