export interface ClaudeMemoryFile {
  path: string
  scope: 'user' | 'project' | 'local'
  content: string
}

export interface ClaudeMemoryUnavailableFile {
  path: string
  scope: 'user' | 'project' | 'local'
}

export interface ClaudeMemoryReadOptions {
  /** Host-configured per-directory project candidate order; user-global
   *  CLAUDE.md is unaffected. Omitted = all built-in candidates. */
  candidates?: readonly string[]
  /** Host-configured per-file UTF-8 byte cap; omitted = 1 MiB. */
  maxSourceBytes?: number
}

export interface ClaudeMemoryReader {
  read(
    cwd: string,
    extraDirs?: readonly string[],
    options?: ClaudeMemoryReadOptions,
  ): Promise<{ files: ClaudeMemoryFile[]; isGitRepo: boolean; unavailable?: ClaudeMemoryUnavailableFile[] }>
}

export function claudeConfigDir(env?: Record<string, string | undefined>, home?: string): string

export function createClaudeMemoryReader(deps?: {
  configDir?: string
  fsRoot?: string
  warn?: (message: string) => void
  statFile?: (path: string) => Promise<{
    isFile(): boolean
    isDirectory(): boolean
    size: number
    mtimeMs: number
  }>
  readFile?: (path: string, encoding: 'utf8') => Promise<string>
}): ClaudeMemoryReader

declare const service: {
  activate(ctx: {
    log: { warn(message: string): void }
    memory: {
      register(
        id: string,
        handler: {
          read(params: {
            cwd: string
            dirs?: readonly string[]
            candidates?: readonly string[]
            maxSourceBytes?: number
          }): Promise<{
            files: ClaudeMemoryFile[]
            isGitRepo: boolean
            unavailable?: ClaudeMemoryUnavailableFile[]
          }>
        },
      ): { dispose(): void }
    }
  }): void
}

export default service
