// Dev-runtime detection and dev-only wiring.
//
// The `appdebug` tool server must never appear in a published run. Two
// signals, both verified to survive `tsx watch`'s fork (the dev:server
// script runs `tsx watch server/cli.ts`):
//
//  1. `process.argv[1]` — the entry module. Running from TypeScript source
//     means `npm run dev:server`, `npm run dev`, or a direct
//     `tsx server/cli.ts`; the bundled `dist/cli.mjs` used by
//     `npx claude-react-web` / `npm run start` / `npm run preview` ends in
//     `.mjs`. THIS IS THE PRIMARY SIGNAL: `npm_lifecycle_event` alone cannot
//     separate dev from prod, because `npm run start` also sets it (to
//     `start`).
//  2. `npm_lifecycle_event` — set by npm for any `npm run <script>`; only the
//     `dev` / `dev:*` forms count.
//
// `NODE_ENV` is deliberately NOT consulted: nothing in this repo sets it, so
// reading it would be a fake interface.

import { createLogger, enableLogRing } from './log.js'
import { createDebugAppTools } from './sdk-tools/app-debug.js'
import { createHistoryTools } from './sdk-tools/history-tools.js'
import type { SessionManager } from './session-manager.js'
import type { ToolServerRegistry } from './tool-servers/registry.js'
import { registerHostBuiltinToolServer } from './tool-servers/builtin-servers.js'

const log = createLogger('dev-mode')

/** `dev` or `dev:<anything>` — deliberately not a bare `startsWith('dev')`,
 *  which would match an unrelated script named e.g. `developed`. */
const DEV_LIFECYCLE = /^dev(:|$)/

/** True when this process is a development run: the entry module is
 *  TypeScript source, or npm launched us via a `dev`/`dev:*` script.
 *
 *  Both inputs are explicit (no default parameter values) so the
 *  `argv1 === undefined` case is reachable in tests — a default of
 *  `process.argv[1]` would silently re-apply whenever a caller passes
 *  `undefined`. */
export function isDevRuntime(
  argv1: string | undefined,
  env: Record<string, string | undefined>,
): boolean {
  if (typeof argv1 === 'string' && /\.tsx?$/.test(argv1)) return true
  const lifecycle = env.npm_lifecycle_event
  return typeof lifecycle === 'string' && DEV_LIFECYCLE.test(lifecycle)
}

export interface DevModeDeps {
  /** Injected rather than importing the singleton so tests can pass a fresh
   *  registry — that avoids adding a test-only `unregister` to production. */
  registry: ToolServerRegistry
  /** The built-in registration builds its per-call context from the real
   *  SessionManager (createHostServices + the session lookup), so this dep is
   *  the manager itself rather than a structural slice; the dev servers only
   *  touch their own narrow host methods. */
  sm: SessionManager
  /** State dir for the host identity's plugin data dir / secrets root. */
  stateDir: string
  /** Log-ring capacity; defaults to 1000 lines. */
  ringCapacity?: number
}

/** Turn on dev mode: start the log ring and register the dev-only first-party
 *  servers (`appdebug`, `history-tools`) under the synthetic host identity.
 *  Registration is idempotent by server id, so re-entry is guarded per server.
 *
 *  Call this BEFORE any session spawns; sessions already running pick the
 *  servers up through the existing per-session first-party toggle (which
 *  re-runs injection), and dormant ones at their next spawn. */
export function enableDevMode(deps: DevModeDeps): void {
  enableLogRing(deps.ringCapacity ?? 1000)
  for (const server of [createDebugAppTools(deps.sm), createHistoryTools(deps.sm)]) {
    if (!registerHostBuiltinToolServer(deps, server)) continue
    const readOnly = server.tools
      .filter((t) => t.annotations?.readOnlyHint === true)
      .map((t) => t.name)
      .sort()
    log.info(`registered ${server.name} (dev runtime) — read-only: ${readOnly.join(', ')}`)
  }
}
