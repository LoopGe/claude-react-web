// Always-on automation channel hub (WS-agnostic, like update-info-hub).
//
// The latest snapshot seeds every new WebSocket connection; every mutation
// publishes an `automation-changed` event. The frame bridge owns the wire
// translation (automations-snapshot / automation-changed). Mutations come
// from this host's service and from the scheduler's peer-store sync, so the
// hub is the single fan-out point for both.

import type { AutomationView, AutomationsSnapshot } from '../shared/automation.js'
import { createAsyncSubscription, type AsyncSubscription } from './async-subscription.js'

export type AutomationHubEvent =
  | { kind: 'snapshot'; snapshot: AutomationsSnapshot }
  | { kind: 'changed'; action: 'upsert' | 'removed'; id: string; automation?: AutomationView; now: number }
  | { kind: 'run-updated'; automationId: string; run: number; now: number }

let latest: AutomationsSnapshot | null = null
const subscribers = new Set<AsyncSubscription<AutomationHubEvent>>()

export function publishAutomationsSnapshot(automations: AutomationView[], now: number): void {
  const snapshot: AutomationsSnapshot = { automations, now }
  latest = snapshot
  for (const sub of subscribers) sub.push({ kind: 'snapshot', snapshot })
}

export function publishAutomationUpserted(automation: AutomationView, now: number): void {
  const current = latest?.automations ?? []
  const index = current.findIndex((a) => a.id === automation.id)
  const automations =
    index >= 0
      ? [...current.slice(0, index), automation, ...current.slice(index + 1)]
      : [...current, automation]
  latest = { automations, now }
  for (const sub of subscribers) {
    sub.push({ kind: 'changed', action: 'upsert', id: automation.id, automation, now })
  }
}

export function publishAutomationRemoved(id: string, now: number): void {
  const current = latest?.automations ?? []
  latest = { automations: current.filter((a) => a.id !== id), now }
  for (const sub of subscribers) {
    sub.push({ kind: 'changed', action: 'removed', id, now })
  }
}

/** Lightweight notification that an automation's run history changed. */
export function publishAutomationRunUpdated(automationId: string, run: number, now: number): void {
  for (const sub of subscribers) {
    sub.push({ kind: 'run-updated', automationId, run, now })
  }
}

export function subscribeAutomations(): {
  iterable: AsyncIterable<AutomationHubEvent>
  snapshot: AutomationsSnapshot | null
  unsubscribe: () => void
} {
  const sub = createAsyncSubscription<AutomationHubEvent>(() => {
    subscribers.delete(sub)
  })
  subscribers.add(sub)
  return {
    iterable: sub.iterable,
    get snapshot() {
      return latest
    },
    unsubscribe: () => {
      sub.end()
      subscribers.delete(sub)
    },
  }
}

/** Test hook — clears module state between unit tests. */
export function __resetAutomationHubForTests(): void {
  latest = null
  for (const sub of subscribers) sub.end()
  subscribers.clear()
}
