// Shared Session fixture helpers for server tests.

import { createSessionRuntime, type Session } from '../session-types.js'

/** Placeholder spawn profile for tests that never read the profile facts. */
export const TEST_SPAWN_PROFILE = {
  id: 'test-profile',
  name: 'Test',
  authToken: '',
  baseUrl: 'https://example.invalid',
  modelList: [],
  recapModel: '',
} as Session['runtime']['capabilities']['spawnProfile']

/** Fresh runtime with test defaults (running: true, empty rings/maps). */
export function makeSessionRuntime(): Session['runtime'] {
  const runtime = createSessionRuntime({ spawnProfile: TEST_SPAWN_PROFILE })
  runtime.turn.running = true
  return runtime
}
