// Shared effort-level cycling: the composer's Ctrl/⌘+T shortcut and the model
// picker's ←/→ / Ctrl+T stepping both walk the same Default → levels order, so
// the cycle lives here instead of drifting between the two entry points.
//
// Default is the `undefined` member of the cycle ("no explicit level"); a
// stored level id is opaque, so a model that no longer offers the current id
// starts the walk from Default.

/** The fields both a DOM KeyboardEvent and React's nativeEvent carry. */
export interface EffortCycleEventLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
}

/** True for Ctrl/⌘+T with no other modifier, ignoring IME composition. */
export function isEffortCycleShortcut(event: EffortCycleEventLike): boolean {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return false
  if (event.isComposing || event.keyCode === 229) return false
  return event.key.toLowerCase() === 't'
}

/** Step `current` through `[Default (undefined), ...levels]` by `delta`.
 *  Wraps at both ends; an unknown `current` starts from Default. */
export function cycleEffortLevel<T extends string>(
  current: T | undefined,
  levels: readonly T[],
  delta: 1 | -1,
): T | undefined {
  const cycle: (T | undefined)[] = [undefined, ...levels]
  const at = cycle.indexOf(current)
  const from = at === -1 ? 0 : at
  return cycle[(from + delta + cycle.length) % cycle.length]
}
