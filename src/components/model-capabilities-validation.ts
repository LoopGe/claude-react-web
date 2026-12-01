// Draft-time validation for the capability editor.
//
// The rules are NOT restated here: `declarationIssues` lives in
// `shared/model-capability` and is the same function the server runs on load
// and on save. That is what lets the card mark a field before the user presses
// Save, and lets the mark disappear the moment the draft is corrected — the
// behaviour DSH's model rows have (`modelRowFailures` recomputed per render).
//
// Consequence worth keeping in mind: a 400 from `PUT /profiles` should only
// ever carry failures the card could already have predicted. The server stays
// authoritative (it also validates what the client cannot see, e.g. a body that
// is not an object at all), the card just does not need a round trip to know.

import {
  declarationIssues,
  type CapabilityIssue,
} from '../../shared/model-capability.js'

/** Every declaration that would be refused, in declaration order. Empty means
 *  a save of this draft can only fail for reasons outside the map itself. */
export function declarationFailures(
  declarations: Readonly<Record<string, unknown>>,
): CapabilityIssue[] {
  return Object.entries(declarations).flatMap(([model, declaration]) =>
    declarationIssues(model, declaration))
}
