// Host registry for transcript importers. It owns the scan snapshot and the
// opaque ref table: a client can only name a ref this registry issued, and a
// ref is valid only for the importer that issued it and the scan generation it
// came from. Conversion is delegated, but validation and publication are not:
// callers receive a validated proposal and publish through the host.

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isSafeSessionId } from '../../shared/transcript-format.js'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type {
  ImportableTranscript,
  ImportableTranscriptsResponse,
  TranscriptImporterDiagnostic,
} from '../../shared/transcript-importers.js'
import type {
  RegistryImportResult,
  TranscriptImporterAdapter,
  TranscriptImporterCandidate,
  TranscriptProposal,
} from './types.js'
import { validateTranscriptEvents } from './validate.js'

const DEFAULT_SCAN_TIMEOUT_MS = 5_000
const DEFAULT_MAX_ROWS = 500
const DEFAULT_MAX_REFS = 10_000

interface RefRecord {
  importerId: string
  candidate: TranscriptImporterCandidate
}

interface RegisteredAdapter {
  adapter: TranscriptImporterAdapter
  refs: Map<string, RefRecord>
}

function sameStat(candidate: TranscriptImporterCandidate, actual: { size: number; mtimeMs: number }): boolean {
  return candidate.bytes === actual.size && candidate.mtimeMs === actual.mtimeMs
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`scan timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export class TranscriptImporterRegistry {
  private readonly adapters = new Map<string, RegisteredAdapter>()
  private readonly inactive = new Set<string>()
  /** Latest scan failure per importer, surfaced on the owning plugin card. */
  private readonly lastScanDiagnostics = new Map<string, string[]>()
  private readonly scanTimeoutMs: number
  private readonly maxRows: number
  private readonly maxRefs: number

  constructor(opts: { scanTimeoutMs?: number; maxRows?: number; maxRefs?: number } = {}) {
    this.scanTimeoutMs = opts.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS
    this.maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS
    this.maxRefs = opts.maxRefs ?? DEFAULT_MAX_REFS
  }

  register(adapter: TranscriptImporterAdapter): () => void {
    if (!adapter.id) throw new Error('transcript importer id is required')
    if (this.adapters.has(adapter.id)) throw new Error(`transcript importer '${adapter.id}' is already registered`)
    if (!adapter.format) throw new Error(`transcript importer '${adapter.id}' has no format`)
    const entry: RegisteredAdapter = { adapter, refs: new Map() }
    this.adapters.set(adapter.id, entry)
    this.inactive.delete(adapter.id)
    this.lastScanDiagnostics.delete(adapter.id)
    return () => this.unregister(adapter.id)
  }

  unregister(id: string): void {
    this.adapters.get(id)?.adapter.dispose?.()
    this.adapters.delete(id)
    this.inactive.delete(id)
    this.lastScanDiagnostics.delete(id)
  }

  setActive(id: string, active: boolean): void {
    if (!this.adapters.has(id)) return
    if (active) this.inactive.delete(id)
    else {
      this.inactive.add(id)
      this.adapters.get(id)?.refs.clear()
      this.lastScanDiagnostics.delete(id)
    }
  }

  list(): Array<{ id: string; title: LocalizedText; format: string; active: boolean }> {
    return Array.from(this.adapters.values(), ({ adapter }) => ({
      id: adapter.id,
      title: adapter.title,
      format: adapter.format,
      active: !this.inactive.has(adapter.id),
    }))
  }

  /** Runtime diagnostics for a plugin's registered importers, from the most
   *  recent scan. Static manifest diagnostics live on the plugin's contribution
   *  resolution; this is the host-side half (root unavailable, handler failure,
   *  timeout, unsafe candidate, …). */
  diagnosticsForPlugin(pluginId: string): string[] {
    if (!pluginId) return []
    const messages: string[] = []
    for (const { adapter } of this.adapters.values()) {
      if (adapter.pluginId !== pluginId) continue
      const scanned = this.lastScanDiagnostics.get(adapter.id)
      if (scanned) messages.push(...scanned)
    }
    return messages
  }

  /** Scan active importers. Per-importer failures are diagnostics, never a
   *  silently empty success. Refs from the previous scan of that importer are
   *  invalidated even when the new scan fails. */
  async scan(query: { cwd?: string } = {}): Promise<ImportableTranscriptsResponse> {
    const sessions: ImportableTranscript[] = []
    const diagnostics: TranscriptImporterDiagnostic[] = []
    const pending: Array<{ importerId: string; adapter: TranscriptImporterAdapter; candidate: TranscriptImporterCandidate }> = []

    for (const { adapter, refs } of this.adapters.values()) {
      refs.clear()
      this.lastScanDiagnostics.delete(adapter.id)
      if (this.inactive.has(adapter.id)) continue
      const adapterDiagnostics: string[] = []
      const warn = (message: string): void => {
        adapterDiagnostics.push(message)
        diagnostics.push({ importerId: adapter.id, message })
      }
      try {
        const scanned = await withTimeout(adapter.scan(query), this.scanTimeoutMs)
        for (const candidate of scanned) {
          if (!isSafeSessionId(candidate.sourceId)) {
            warn(`unsafe source id skipped: ${candidate.sourceId}`)
            continue
          }
          if (typeof candidate.cwd !== 'string' || !candidate.cwd) {
            warn(`candidate ${candidate.sourceId} has no cwd; skipped`)
            continue
          }
          pending.push({ importerId: adapter.id, adapter, candidate })
        }
      } catch (err) {
        warn(err instanceof Error ? err.message : String(err))
      }
      if (adapterDiagnostics.length > 0) this.lastScanDiagnostics.set(adapter.id, adapterDiagnostics)
    }

    pending.sort((a, b) => b.candidate.updatedAt - a.candidate.updatedAt)
    for (const { importerId, adapter, candidate } of pending.slice(0, this.maxRows)) {
      const ref = randomUUID()
      const entry = this.adapters.get(importerId)
      if (!entry) continue
      entry.refs.set(ref, { importerId, candidate })
      this.trimRefs()
      sessions.push({
        importerId,
        importerTitle: adapter.title,
        format: adapter.format,
        ref,
        sourceId: candidate.sourceId,
        ...(candidate.title === undefined ? {} : { title: candidate.title }),
        cwd: candidate.cwd,
        updatedAt: candidate.updatedAt,
        ...(candidate.preview === undefined ? {} : { preview: candidate.preview }),
        bytes: candidate.bytes,
        mtimeMs: candidate.mtimeMs,
      })
    }
    return { sessions, diagnostics }
  }

  /** Resolve one ref, re-stat the source, convert, and validate. The result is
   *  still only a proposal: callers must publish through `publishTranscriptLog`
   *  (the manager does this under its per-session op lock). */
  async import(input: { importerId: string; ref: string }): Promise<RegistryImportResult> {
    const entry = this.adapters.get(input.importerId)
    if (!entry || this.inactive.has(input.importerId)) {
      return { ok: false, reason: `importer '${input.importerId}' is not active` }
    }
    const record = entry.refs.get(input.ref)
    if (!record || record.importerId !== input.importerId) {
      return { ok: false, reason: 'unknown or stale transcript ref' }
    }
    const { candidate } = record
    let actual: { size: number; mtimeMs: number }
    try {
      const s = await stat(candidate.absolutePath)
      actual = { size: s.size, mtimeMs: s.mtimeMs }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      return { ok: false, reason: `cannot stat transcript source${code ? ` (${code})` : ''}` }
    }
    if (!sameStat(candidate, actual)) {
      return { ok: false, reason: 'transcript source changed since scan; rescan and try again' }
    }

    let proposal: TranscriptProposal
    try {
      proposal = await entry.adapter.convert(candidate)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      return { ok: false, reason: `conversion failed${code ? ` (${code})` : ''}` }
    }
    if (!proposal.ok) return proposal
    const validated = validateTranscriptEvents(proposal.events, candidate.sourceId)
    if (!validated.ok) return validated
    return {
      ok: true,
      targetId: candidate.sourceId,
      cwd: candidate.cwd,
      ...(candidate.title === undefined ? {} : { title: candidate.title }),
      updatedAt: candidate.updatedAt,
      events: validated.events,
      ...(proposal.warnings ? { warnings: proposal.warnings } : {}),
    }
  }

  /** Resume adoption: ask active `adoptOnResume` importers for the one source
   *  matching a session id. The returned proposal still needs host
   *  publication; this method never writes. No source is a quiet negative. */
  async adopt(sourceId: string): Promise<RegistryImportResult> {
    if (!isSafeSessionId(sourceId)) return { ok: false, reason: 'unsafe source id' }
    for (const { adapter } of this.adapters.values()) {
      if (this.inactive.has(adapter.id) || !adapter.adoptOnResume || !adapter.lookup) continue
      let candidate: TranscriptImporterCandidate | undefined
      try {
        candidate = await withTimeout(adapter.lookup(sourceId), this.scanTimeoutMs)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        return { ok: false, reason: `adoption lookup failed${code ? ` (${code})` : ''}`, importerId: adapter.id }
      }
      if (!candidate) continue
      if (candidate.sourceId !== sourceId || !isSafeSessionId(candidate.sourceId)) continue
      if (typeof candidate.cwd !== 'string' || !candidate.cwd) continue
      let actual: { size: number; mtimeMs: number }
      try {
        const s = await stat(candidate.absolutePath)
        actual = { size: s.size, mtimeMs: s.mtimeMs }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        return { ok: false, reason: `cannot stat transcript source${code ? ` (${code})` : ''}`, importerId: adapter.id }
      }
      if (!sameStat(candidate, actual)) {
        return { ok: false, reason: 'transcript source changed since scan', importerId: adapter.id }
      }
      let proposal: TranscriptProposal
      try {
        proposal = await adapter.convert(candidate)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        return { ok: false, reason: `conversion failed${code ? ` (${code})` : ''}`, importerId: adapter.id }
      }
      if (!proposal.ok) return { ...proposal, importerId: adapter.id }
      const validated = validateTranscriptEvents(proposal.events, candidate.sourceId)
      if (!validated.ok) return { ...validated, importerId: adapter.id }
      return {
        ok: true,
        targetId: candidate.sourceId,
        cwd: candidate.cwd,
        ...(candidate.title === undefined ? {} : { title: candidate.title }),
        updatedAt: candidate.updatedAt,
        events: validated.events,
        ...(proposal.warnings ? { warnings: proposal.warnings } : {}),
        importerId: adapter.id,
      }
    }
    return { ok: false, reason: 'no active resume source found', noSource: true }
  }

  private trimRefs(): void {
    let total = 0
    for (const { refs } of this.adapters.values()) total += refs.size
    if (total <= this.maxRefs) return
    for (const { refs } of this.adapters.values()) {
      while (total > this.maxRefs && refs.size > 0) {
        const oldest = refs.keys().next().value
        if (oldest === undefined) break
        refs.delete(oldest)
        total--
      }
    }
  }
}
