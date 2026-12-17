// Durable application of the neutral resume repair to a session log: synthetic
// tool/result events for unanswered tool calls, then a marked `turn/end`
// closing any main-thread turn the dead process left open. Shared by
// NativeSession.resume (in-process) and NativeProvider.prepareResume (before
// the host reads the resume history seed).

import type { NativeSessionLog } from './log.js'
import { neutralEventsOf } from './neutral-read.js'
import { repairInterruptedTurn, type RepairResult } from './replay.js'

/** Append `repair`'s synthetic tool results and (when present) the marked
 *  `turn/end` close to `log`. Returns true when anything was appended. */
export function applyInterruptedTurnRepair(log: NativeSessionLog, repair: RepairResult): boolean {
  if (repair.synthetic.length === 0 && !repair.close) return false
  for (const event of repair.synthetic) log.append(event)
  if (repair.close) {
    log.append({
      type: 'turn/end',
      time: repair.close.time,
      data: { reason: 'interrupted', repaired: true, resultUuid: repair.close.resultUuid },
    })
  }
  return true
}

/** Recompute the repair from `log`'s current neutral events and apply it. */
export function persistInterruptedTurnRepair(
  log: NativeSessionLog,
  opts?: { now?: () => Date },
): boolean {
  const repair = repairInterruptedTurn(neutralEventsOf(log).slice(), opts)
  return applyInterruptedTurnRepair(log, repair)
}
