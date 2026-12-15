// Fail-closed sandbox errors. A configured sandbox whose backend cannot
// enforce the requested mode must stop the tool BEFORE it spawns anything;
// tools render this as a `SANDBOX_UNAVAILABLE` tool error.

export const SANDBOX_UNAVAILABLE_CODE = 'SANDBOX_UNAVAILABLE'

export class SandboxUnavailableError extends Error {
  readonly code = SANDBOX_UNAVAILABLE_CODE

  constructor(message: string) {
    super(message)
    this.name = 'SandboxUnavailableError'
  }
}