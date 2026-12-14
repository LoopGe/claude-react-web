// UI state routes: read/apply explicit operations for session groups,
// group/sidebar order and collapsed groups. The store turns the op list into
// a revisioned document merged across the web and desktop hosts; see
// shared/ui-state.ts and server/ui-state-store.ts.

import { Hono } from 'hono'
import type { UiStateStore } from '../ui-state-store.js'
import { coerceUiState, coerceUiStateOp, type UiStateOp } from '../../shared/ui-state.js'
import { HttpError } from '../errors.js'
import { createErrorHandler } from '../errors.js'
import { safeJson } from './index.js'
import { createLogger } from '../log.js'

const log = createLogger('ui-state')
/** A single mutation batch never comes close to this; the cap only bounds a
 *  malformed/hostile local request. */
const MAX_OPS = 10_000

export function buildUiStateRouter(store: UiStateStore): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[ui-state]'))

  /** GET / — return the canonical snapshot. */
  app.get('/', (c) => {
    return c.json({ uiState: store.getState() })
  })

  /** PUT / — apply explicit operations. A full-document write cannot be
   *  merged safely: an absent id is indistinguishable from "deleted" and
   *  "never seen". The client therefore sends only what changed. */
  app.put('/', async (c) => {
    const body = await safeJson<{ ops?: unknown }>(c.req)
    if (!Array.isArray(body.ops)) throw new HttpError(400, 'invalid ui-state ops')
    if (body.ops.length > MAX_OPS) throw new HttpError(400, 'ui-state op batch too large')
    const ops: UiStateOp[] = []
    for (const raw of body.ops) {
      const op = coerceUiStateOp(raw)
      if (!op) throw new HttpError(400, 'invalid ui-state op')
      ops.push(op)
    }
    store.applyOps(ops)
    return c.json({ uiState: store.getState() })
  })

  /** POST /import — one-time migration from legacy localStorage data.
   *  Only writes if ui-state.json does not already exist. */
  app.post('/import', async (c) => {
    const body = await safeJson<unknown>(c.req)
    const applied = await store.importFromLegacy(coerceUiState(body))
    log.info(`import: applied=${applied}`)
    return c.json({ applied, uiState: store.getState() })
  })

  return app
}