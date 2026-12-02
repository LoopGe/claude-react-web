// Host-only transcript-importer adapter contract. T0 registers trusted,
// in-tree adapters (the Claude CLI reader) directly; T1 will adapt a plugin
// handler to this same internal shape after the host has resolved its roots
// and issued opaque file refs. Adapters never publish: they only enumerate
// candidates and return a proposal.

import type { NativeSessionEvent } from '../providers/native/vocabulary/session-event.js'

/** A scanned candidate plus the host-only source facts needed to re-stat it.
 *  `absolutePath` is never serialized to the client. */
export interface TranscriptImporterCandidate {
  sourceId: string
  title?: string
  cwd: string
  updatedAt: number
  preview?: string
  bytes: number
  mtimeMs: number
  absolutePath: string
}

export type TranscriptProposal =
  | { ok: true; events: NativeSessionEvent[]; warnings?: string[] }
  | { ok: false; reason: string; index?: number }

export interface TranscriptImporterAdapter {
  /** Qualified id; one adapter per id. */
  id: string
  title: string
  /** Diagnostic/format identity, e.g. `claude-cli`. */
  format: string
  /** List candidates. The registry enforces the row cap and timeout. */
  scan(query: { cwd?: string }): Promise<TranscriptImporterCandidate[]>
  /** Read and convert exactly the candidate the registry re-stat'd. */
  convert(candidate: TranscriptImporterCandidate): Promise<TranscriptProposal>
}

export type RegistryImportResult =
  | {
      ok: true
      targetId: string
      cwd: string
      title?: string
      updatedAt: number
      events: NativeSessionEvent[]
      warnings?: string[]
    }
  | { ok: false; reason: string; index?: number }
