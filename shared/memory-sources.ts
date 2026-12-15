// Memory-source contract shared by the host and service plugins.
//
// A memory source contributes instruction files (project rules, user rules)
// to the native provider's workspace-instruction context. The host owns the
// merge, the time box and validation; a source only reads files and returns
// text. The shapes mirror the native core's NativeMemoryReadResult on purpose,
// so the host passes a validated result through without translating it.

export type MemorySourceScope = 'user' | 'project' | 'local'

export interface MemorySourceFile {
  /** Absolute filesystem path, used for dedup and shown in the prompt. */
  path: string
  scope: MemorySourceScope
  content: string
}

/** A candidate instruction file the source could not read this pass (I/O
 *  error or over-cap) — distinct from an absent file. The host keeps the last
 *  visible instructions for its directory group instead of removing them. */
export interface MemorySourceUnavailableFile {
  path: string
  scope: MemorySourceScope
}

export interface MemorySourceReadResult {
  files: MemorySourceFile[]
  /** True when the source resolved `cwd` inside a git repository. The host
   *  ORs this across sources; omitted means "no opinion". */
  isGitRepo?: boolean
  /** Existing-but-unreadable candidates (see MemorySourceUnavailableFile). */
  unavailable?: readonly MemorySourceUnavailableFile[]
}

export interface MemorySourceReadParams {
  /** The session's working directory (absolute). */
  cwd: string
  /** Extra absolute directories to probe for nested instruction files
   *  (touched/active descendant scopes). Optional: sources that ignore it
   *  simply contribute baseline-chain files only. */
  dirs?: readonly string[]
  /** Resolved per-directory project candidate order (base files, then local
   *  overlays). A source may skip candidates outside this list; the host
   *  filters returned files anyway. User-global files are not affected. */
  candidates?: readonly string[]
  /** Configured per-file UTF-8 byte cap; omitted = the source's own default
   *  (1 MiB). Over-cap files must be reported as unavailable, never truncated. */
  maxSourceBytes?: number
}

/** Registered by a plugin through `ctx.memory.register`. `signal` aborts when
 *  the host time box fires; a late result is discarded either way. */
export interface PluginMemorySourceHandler {
  read(
    params: MemorySourceReadParams,
    api: { signal: AbortSignal },
  ): MemorySourceReadResult | Promise<MemorySourceReadResult>
}
