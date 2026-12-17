// Host-provided connector runtime context (model-visible, KV-cache safe).
//
// Connector plugins contribute host-generated text entries here:
//   - managed MCP connectors: the "tools named mcp__<server>__* come from the
//     <Name> plugin" guidance;
//   - CLI accounts: the absolute CLI path (+ skill script PATH hint) once the
//     CLI is ready.
// The native provider reads the list at each round-top drain and reconciles it
// into a durable sourced user message (never a system-prompt mutation).

export interface ConnectorContextEntry {
  /** Stable entry id: `mcp:<server>` or `cli:<name>`. */
  id: string
  text: string
}

export class ConnectorContextRegistry {
  private readonly entries = new Map<string, string>()
  private readonly listeners = new Set<() => void>()

  /** Insert or replace one entry (no-op when the text is unchanged). */
  upsert(id: string, text: string): void {
    if (!id || !text.trim()) return
    if (this.entries.get(id) === text) return
    this.entries.set(id, text)
    this.emit()
  }

  remove(id: string): void {
    if (!this.entries.delete(id)) return
    this.emit()
  }

  list(): ConnectorContextEntry[] {
    return [...this.entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, text]) => ({ id, text }))
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Test helper: drop every entry without notifying. */
  clear(): void {
    this.entries.clear()
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* best effort */ }
    }
  }
}

/** Process-wide registry (native host ports read it; connector services write
 *  into it through the runtime pool). */
export const connectorContextRegistry = new ConnectorContextRegistry()
