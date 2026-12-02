// Transcript-import wire contract shared by the host routes and (later) the
// plugin-facing API. A row is a *proposal*: the authoritative validation and
// native-log publication stay host-side. `ref` is opaque and scoped to one
// importer's most recent scan — clients must never receive a filesystem path.

export interface ImportableTranscript {
  /** Qualified importer id, e.g. `claude-cli`. */
  importerId: string
  /** Human label shown beside rows from this importer. */
  importerTitle: string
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
