// Host-only transcript-importer adapter contract. T0 registers trusted,
// in-tree adapters; T1 wraps a plugin handler into this same internal shape
// after the host has resolved its roots and issued opaque file refs. Adapters
// never publish: they only enumerate candidates and return a proposal.

import type { NativeSessionEvent } from '../providers/native/vocabulary/session-event.js'
import type { TranscriptRootId } from '../../shared/transcript-importers.js'

/** A scanned candidate plus the host-only source facts needed to re-stat it.
 *  `absolutePath` and `sourceRef` are never serialized to the client. */
export interface TranscriptImporterCandidate {
  sourceId: string
  title?: string
  cwd: string
  updatedAt: number
  preview?: string
  bytes: number
  mtimeMs: number
  absolutePath: string
  /** Plugin file ref, retained so the wrapper can find its IO record. */
  sourceRef?: string
}

export type TranscriptProposal =
  | { ok: true; events: NativeSessionEvent[]; warnings?: string[] }
  | { ok: false; reason: string; index?: number }

import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'

export interface TranscriptImporterAdapter {
  /** Qualified id; one adapter per id. */
  id: string
  /** Manifest label; the client resolves it for its own locale. */
  title: LocalizedText
  /** Diagnostic/format identity, e.g. `claude-cli`. */
  format: string
  /** Plugin that registered this adapter, if any. */
  pluginId?: string
  /** Manifest-declared root catalog names, for host IO construction. */
  roots?: TranscriptRootId[]
  /** Participate in resume adoption when the plugin is active. */
  adoptOnResume?: boolean
  /** List candidates. The registry enforces the row cap and timeout. */
  scan(query: { cwd?: string }): Promise<TranscriptImporterCandidate[]>
  /** Read and convert exactly the candidate the registry re-stat'd. */
  convert(candidate: TranscriptImporterCandidate): Promise<TranscriptProposal>
  /** Optional resume lookup; only adapters with `adoptOnResume` are asked. */
  lookup?(sourceId: string): Promise<TranscriptImporterCandidate | undefined>
  /** Release any scan-scoped references. */
  dispose?(): void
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
      importerId?: string
    }
  | { ok: false; reason: string; index?: number; noSource?: boolean; importerId?: string }
