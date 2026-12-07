// The model-settings card answers two different questions, and conflating them
// is what made the old UI lie: "did my edit reach the config?" and "is the
// config what sessions are using?". `changed` and `pending` are now separate
// facts in the `PUT /profiles/:id` reply, so the card holds them separately too
// — this is the whole state machine, pure and testable, instead of three
// booleans scattered through the component.
//
//   clean ──edit──▶ dirty ──saved(changed, pending)──▶ saved(changed, pending)
//     ▲               │                                   │
//     └──── refused ──┘◀────────────── edit ──────────────┘
//
// `pending` only exists after a save: an unsaved draft cannot be behind, and a
// save that changed nothing cannot have left anything behind either (the server
// computed `pending` by diffing resolved capabilities and context-window
// overrides, so it is empty when neither map moved).

export type CapApplyState =
  | { kind: 'clean' }
  | { kind: 'dirty' }
  | { kind: 'saved'; changed: boolean; pending: readonly string[] }

export type CapApplyEvent =
  /** The user touched a declaration (or the model list it addresses). */
  | { type: 'edit' }
  /** `PUT` succeeded; these are the server's two facts, not inferred here. */
  | { type: 'saved'; changed: boolean; pending: readonly string[] }
  /** `PUT` was refused: the draft is still a draft. */
  | { type: 'refused' }
  /** Explicit restart answered with a recomputed pending set (busy remains). */
  | { type: 'restarted'; pending: readonly string[] }

export const CLEAN: CapApplyState = { kind: 'clean' }

export function reduceCapApply(state: CapApplyState, event: CapApplyEvent): CapApplyState {
  switch (event.type) {
    case 'edit':
      return state.kind === 'dirty' ? state : { kind: 'dirty' }
    case 'saved':
      return { kind: 'saved', changed: event.changed, pending: [...event.pending] }
    case 'refused':
      return { kind: 'dirty' }
    case 'restarted':
      // A restart can only narrow what is behind; it never edits the draft.
      return state.kind === 'saved' ? { kind: 'saved', changed: state.changed, pending: [...event.pending] } : state
  }
}

/** The sessions the restart button may act on — none while the card is dirty. */
export function capApplyPending(state: CapApplyState): readonly string[] {
  return state.kind === 'saved' ? state.pending : []
}

export interface CapApplyLine {
  tone: 'clean' | 'dirty' | 'applied' | 'pending'
  text: string
}

/** One sentence that says which of the two facts the card is in. Never claims
 *  a session picked the saved model settings up: a session keeps the profile it
 *  spawned with, and only an explicit restart moves it. */
export function capApplyLine(state: CapApplyState): CapApplyLine {
  if (state.kind === 'clean') {
    return { tone: 'clean', text: 'In effect — new sessions spawn with the saved model settings.' }
  }
  if (state.kind === 'dirty') {
    return { tone: 'dirty', text: 'Draft — not saved yet.' }
  }
  const n = state.pending.length
  if (n > 0) {
    return {
      tone: 'pending',
      text: `Saved — ${n} running session${n === 1 ? ' still uses' : 's still use'} the previous model settings. A session keeps the profile it spawned with; restart to apply the saved values.`,
    }
  }
  if (!state.changed) {
    return { tone: 'applied', text: 'Saved — the model settings did not change, so no session fell behind.' }
  }
  return { tone: 'applied', text: 'Saved — no running session uses these model settings yet.' }
}
