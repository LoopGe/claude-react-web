// Default deadline policy for MCP connections. Shared so the native
// provider's per-session view (native/mcp/connections.ts), the host-global
// shared stdio record (native/mcp/shared-record.ts) and the settings
// test-connection probe (server/mcp-config.ts) race the same handshake
// against ONE value — raising one without the others would let the probe
// and the real connection disagree about the same server.

/** Handshake deadline: the connect + initialize race (and the settings
 *  probe's OAuth legs). Overridable per connections/record via
 *  `connectTimeoutMs`; the probe uses it directly. */
export const MCP_CONNECT_TIMEOUT_MS = 30_000

/** Per-tool-call deadline. Overridable via `toolTimeoutMs`. */
export const MCP_TOOL_TIMEOUT_MS = 120_000

/** Bounded-teardown deadline: `client.close()` and the child-exit
 *  confirmation each race against it (shared-record only). Overridable via
 *  `closeTimeoutMs`. */
export const MCP_CLOSE_TIMEOUT_MS = 5_000
