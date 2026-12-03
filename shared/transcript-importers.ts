// Transcript-import wire contract shared by the host routes and the
// plugin-facing importer API. A row is a *proposal*: the authoritative
// validation and native-log publication stay host-side. `ref` is opaque and
// scoped to one importer's most recent scan — clients must never receive a
// filesystem path.

import type { LocalizedText } from './app-plugins/localized-text.js'

export interface ImportableTranscript {
  /** Qualified importer id, e.g. `claude-cli`. */
  importerId: string
  /** Human label shown beside rows from this importer (resolved client-side). */
  importerTitle: LocalizedText
  /** Diagnostic format identity, e.g. `claude-cli`. */
  format: string
  /** Host-issued opaque handle; the only value accepted by POST /sessions/import. */
  ref: string
  /** External session id. The host reuses it as the native session id. */
  sourceId: string
  title?: string
  cwd: string
  /** Source-file modification time, ms. */
  updatedAt: number
  preview?: string
  bytes: number
  mtimeMs: number
}

export interface TranscriptImporterDiagnostic {
  importerId: string
  message: string
}

export interface ImportableTranscriptsResponse {
  sessions: ImportableTranscript[]
  diagnostics: TranscriptImporterDiagnostic[]
}

export type TranscriptImportResponse =
  | { ok: true; status: 'imported' | 'alreadyImported'; sessionId: string; events: number }
  | { ok: false; reason: string; index?: number }

// ── Plugin-facing importer contract ─────────────────────────────────
//
// A plugin never receives a path. `walk` returns root-relative entries with
// host-issued opaque refs; `read` accepts only a ref this importer's current
// scan issued. The host resolves roots from the manifest's declared catalog
// entries and enforces the byte cap before handing bytes to the plugin.

/** Manifest-level root ids. A root is a host-owned catalog name, never a path. */
export const TRANSCRIPT_ROOT_IDS = ['claude.projects'] as const
export type TranscriptRootId = (typeof TRANSCRIPT_ROOT_IDS)[number]

export interface TranscriptFileInfo {
  /** Opaque, host-issued handle. The plugin may pass this back to `read`. */
  ref: string
  /** Path relative to the declared root, using `/` separators. */
  relPath: string
  bytes: number
  mtimeMs: number
}

export interface TranscriptCandidate {
  ref: string
  sourceId: string
  title?: string
  cwd: string
  updatedAt: number
  preview?: string
  bytes: number
  mtimeMs: number
}

export type PluginTranscriptProposal =
  | { ok: true; events: unknown[]; warnings?: string[] }
  | { ok: false; reason: string; index?: number }

export interface TranscriptReadOptions {
  /** Defaults to the full file; full reads refuse when the file exceeds it. */
  maxBytes?: number
  /** A head/tail window. Omit for the full file. */
  from?: 'start' | 'end'
}

export interface TranscriptIO {
  walk(root: TranscriptRootId, opts?: { maxDepth?: number; maxFiles?: number }): Promise<TranscriptFileInfo[]>
  read(file: Pick<TranscriptFileInfo, 'ref'>, opts?: TranscriptReadOptions): Promise<string>
}

export interface PluginTranscriptImporterHandler {
  scan(io: TranscriptIO): Promise<TranscriptCandidate[]>
  /** Optional resume hook: find the one source for an existing session id. */
  lookup?(sourceId: string, io: TranscriptIO): Promise<TranscriptCandidate | undefined>
  convert(candidate: TranscriptCandidate, io: TranscriptIO): Promise<PluginTranscriptProposal>
}
