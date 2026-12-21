// Wizard step table — the single source of truth for the setup wizard.
//
// Lives in its own module rather than inside SetupPage.tsx so the host-shape
// drift-guard tests can import STEPS directly without tripping the
// react-refresh/only-export-components rule (a component file may only
// export components).
//
// Adding a step is a one-element edit in STEPS — the Step union, TOTAL_STEPS,
// the progress map, and the subtitle/short-name lookups all derive from it.
//
// The wizard starts at Auth Token (id 1): native is the only provider, so the
// former CLI-environment check is gone. Ids are kept stable (not renumbered)
// so any persisted ?step=N reference keeps its meaning; the progress dots /
// counters use array index, not id.
//
// `subtitle` holds a dictionary key, not copy: the step table is a pure data
// module with no locale, so it can only name the string. `short` stays English
// because it is only ever composed into the dots' aria-label ("Step 3 of 7:
// MCP (current step)"), which a screen-reader test pins verbatim.

import { isDesktopHost } from '../host-capabilities'

export const STEPS = [
  { id: 1, short: 'Auth Token', subtitle: 'step.subtitle.1' },
  { id: 2, short: 'Models', subtitle: 'step.subtitle.2' },
  { id: 3, short: 'MCP', subtitle: 'step.subtitle.3' },
  { id: 4, short: 'Notifications', subtitle: 'step.subtitle.4' },
  // Web host only — the desktop app updates its own Electron bundle
  // (electron-updater feed), not via the npm registry, and has no TCP server
  // to auto-start (Electron login items are a separate future feature).
  ...(isDesktopHost()
    ? []
    : [
        { id: 5, short: 'Updates', subtitle: 'step.subtitle.5' } as const,
        { id: 6, short: 'Autostart', subtitle: 'step.subtitle.6' } as const,
      ]),
  { id: 7, short: 'Finish', subtitle: 'step.subtitle.7' },
] as const satisfies readonly { id: number; short: string; subtitle: StepSubtitle }[]

export type Step = (typeof STEPS)[number]['id']
export const TOTAL_STEPS = STEPS.length
export const FIRST_STEP: Step = STEPS[0].id
export const LAST_STEP: Step = STEPS[STEPS.length - 1].id

/** Keys the wizard's `setup` dictionary must define for each step subtitle.
 *  Restated here rather than imported from shared/i18n/dictionaries: the copy
 *  gate forbids a component module from importing the dictionary tables, and a
 *  missing key surfaces immediately as the raw key rendered in the header. */
export type StepSubtitle =
  | 'step.subtitle.1'
  | 'step.subtitle.2'
  | 'step.subtitle.3'
  | 'step.subtitle.4'
  | 'step.subtitle.5'
  | 'step.subtitle.6'
  | 'step.subtitle.7'

/** id→meta lookup by Map: ids no longer align with array positions now that
 *  host-conditional steps can be absent (desktop has no Updates / Autostart). */
const STEP_BY_ID = new Map<number, (typeof STEPS)[number]>(STEPS.map((s) => [s.id, s]))
export const stepMeta = (id: Step) => STEP_BY_ID.get(id)!

/** Array position of a step id — the display ordinal's base and the anchor
 *  for navigation. */
export const stepIndex = (id: Step): number => STEPS.findIndex((s) => s.id === id)

/** Array-order neighbours. Navigation MUST walk the STEPS array, never use
 *  id±1 arithmetic: the desktop host omits ids 5 and 6 (no Updates / Autostart
 *  steps), so id+1 from 'Notifications' lands on an id with no meta and
 *  stepMeta() returns undefined — the "Cannot read properties of undefined
 *  (reading 'subtitle')" crash of the packaged desktop wizard. */
export const nextStepId = (id: Step): Step | undefined => {
  const next = STEPS[stepIndex(id) + 1]
  return next ? next.id : undefined
}
export const prevStepId = (id: Step): Step | undefined => {
  const prev = STEPS[stepIndex(id) - 1]
  return prev ? prev.id : undefined
}
