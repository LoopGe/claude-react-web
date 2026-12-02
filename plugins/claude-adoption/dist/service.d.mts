export interface PluginTranscriptHandler {
  scan(io: unknown): Promise<unknown[]>
  lookup?(sourceId: string, io: unknown): Promise<unknown | undefined>
  convert(candidate: unknown, io: unknown): Promise<unknown>
}

declare const service: {
  activate(ctx: { transcripts: { register(id: string, handler: PluginTranscriptHandler): { dispose(): void } } }): void
}

export default service
