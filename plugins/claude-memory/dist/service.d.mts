export interface ClaudeMemoryFile {
  path: string
  scope: 'user' | 'project' | 'local'
  content: string
}

export interface ClaudeMemoryUnavailableFile {
  path: string
  scope: 'user' | 'project' | 'local'
}

export interface ClaudeMemoryReader {
  read(
    cwd: string,
    extraDirs?: readonly string[],
  ): Promise<{ files: ClaudeMemoryFile[]; isGitRepo: boolean; unavailable?: ClaudeMemoryUnavailableFile[] }>
}

export function claudeConfigDir(env?: Record<string, string | undefined>, home?: string): string

export function createClaudeMemoryReader(deps?: {
  configDir?: string
  fsRoot?: string
  warn?: (message: string) => void
}): ClaudeMemoryReader

declare const service: {
  activate(ctx: {
    log: { warn(message: string): void }
    memory: {
      register(
        id: string,
        handler: {
          read(params: { cwd: string; dirs?: readonly string[] }): Promise<{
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
