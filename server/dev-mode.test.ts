import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { isDevRuntime, enableDevMode } from './dev-mode.js'
import { ToolServerRegistry } from './tool-servers/registry.js'
import { DEBUG_TOOLS_SERVER_NAME } from './sdk-tools/app-debug.js'
import { HISTORY_TOOLS_SERVER_NAME } from './sdk-tools/history-tools.js'
import { disableLogRing, isLogRingEnabled } from './log.js'
import { tempDir, rmRf } from './__test-utils__/index.js'
import type { SessionManager } from './session-manager.js'

const stateDir = tempDir('dev-mode')
afterAll(() => rmRf(stateDir))

/** A SessionManager double: the narrow DebugHost / HistoryHost slices are
 *  never invoked by these assertions, and `get` satisfies the host built-in
 *  context factory during injection. */
function fakeHost(): SessionManager {
  return {
    debugSessions: vi.fn(() => []),
    debugSession: vi.fn(async () => ({}) as never),
    setCliDebug: vi.fn(async () => ({})),
    send: vi.fn(async () => {}),
    clientDebugRequest: vi.fn(async () => ({})),
    list: vi.fn(() => []),
    searchMessages: vi.fn(async () => []),
    getHistoryPage: vi.fn(async () => ({ messages: [], totalCount: 0, startIndex: 0, hasMore: false })),
    get: vi.fn((id: string) => ({ id, cwd: null })),
  } as unknown as SessionManager
}

function readOnlyNames(registry: ToolServerRegistry, serverId: string): string[] {
  return registry.get(serverId)!.tools
    .filter((t) => t.annotations?.readOnlyHint === true)
    .map((t) => t.name)
    .sort()
}

describe('isDevRuntime', () => {
  it('is true for a .ts / .tsx entry (npm run dev:server, direct tsx)', () => {
    expect(isDevRuntime('C:\\codes\\claude-react-web\\server\\cli.ts', {})).toBe(true)
    expect(isDevRuntime('/repo/server/cli.tsx', {})).toBe(true)
  })

  it('is true from source even when npm reports a non-dev lifecycle', () => {
    expect(isDevRuntime('/repo/server/cli.ts', { npm_lifecycle_event: 'start' })).toBe(true)
  })

  it('is true for an npm dev/dev:* lifecycle even without a .ts entry', () => {
    expect(isDevRuntime('/repo/dist/cli.mjs', { npm_lifecycle_event: 'dev' })).toBe(true)
    expect(isDevRuntime('/repo/dist/cli.mjs', { npm_lifecycle_event: 'dev:server' })).toBe(true)
  })

  it('is FALSE for the bundled .mjs entry — the published path', () => {
    expect(
      isDevRuntime('C:\\x\\node_modules\\claude-react-web\\dist\\cli.mjs', {
        npm_lifecycle_event: 'start',
      }),
    ).toBe(false)
    expect(isDevRuntime('/repo/dist/cli.mjs', {})).toBe(false)
  })

  it('is FALSE for npm run start / preview (lifecycle set, but not dev)', () => {
    expect(isDevRuntime('/repo/dist/cli.mjs', { npm_lifecycle_event: 'start' })).toBe(false)
    expect(isDevRuntime('/repo/dist/cli.mjs', { npm_lifecycle_event: 'preview' })).toBe(false)
  })

  it('does not treat a dev-PREFIXED script as dev', () => {
    expect(isDevRuntime('/repo/dist/cli.mjs', { npm_lifecycle_event: 'developed' })).toBe(false)
  })

  it('is false when argv[1] is undefined and no lifecycle is set', () => {
    expect(isDevRuntime(undefined, {})).toBe(false)
  })
})

describe('enableDevMode', () => {
  afterEach(() => disableLogRing())

  it('enables the ring and registers the appdebug + history-tools servers', () => {
    const registry = new ToolServerRegistry()
    enableDevMode({ registry, sm: fakeHost(), stateDir, ringCapacity: 7 })
    expect(isLogRingEnabled()).toBe(true)
    expect(registry.get(DEBUG_TOOLS_SERVER_NAME)?.serverId).toBe(DEBUG_TOOLS_SERVER_NAME)
    expect(registry.get(HISTORY_TOOLS_SERVER_NAME)?.serverId).toBe(HISTORY_TOOLS_SERVER_NAME)
    expect(registry.list()).toHaveLength(2)
  })

  it('registers the 8 read tools as read-only and injects with no cwd', () => {
    const registry = new ToolServerRegistry()
    enableDevMode({ registry, sm: fakeHost(), stateDir })
    expect(readOnlyNames(registry, DEBUG_TOOLS_SERVER_NAME)).toEqual([
      'console_read', 'dom_computed_styles', 'dom_query', 'dom_screenshot', 'logs', 'metrics', 'session', 'sessions',
    ])
    // requiresCwd:false → injected even without a cwd.
    const injected = registry.injectAll(null, 's1', (n) => n === DEBUG_TOOLS_SERVER_NAME)
    expect(Object.keys(injected ?? {})).toEqual([DEBUG_TOOLS_SERVER_NAME])
  })

  it('is idempotent — a second call does not re-register', () => {
    const registry = new ToolServerRegistry()
    enableDevMode({ registry, sm: fakeHost(), stateDir })
    expect(() => enableDevMode({ registry, sm: fakeHost(), stateDir })).not.toThrow()
    expect(registry.list()).toHaveLength(2)
    expect(isLogRingEnabled()).toBe(true)
  })

  it('registers the 3 history tools as read-only and injects with no cwd', () => {
    const registry = new ToolServerRegistry()
    enableDevMode({ registry, sm: fakeHost(), stateDir })
    expect(readOnlyNames(registry, HISTORY_TOOLS_SERVER_NAME)).toEqual([
      'history_list_sessions', 'history_read_context', 'history_search',
    ])
    // requiresCwd:false → injected even without a cwd.
    const injected = registry.injectAll(null, 's1', (n) => n === HISTORY_TOOLS_SERVER_NAME)
    expect(Object.keys(injected ?? {})).toEqual([HISTORY_TOOLS_SERVER_NAME])
  })
})
