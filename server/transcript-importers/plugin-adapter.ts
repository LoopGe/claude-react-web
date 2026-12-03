// Wrap a plugin transcript handler in the host adapter shape. The plugin
// never sees a path: it walks a declared root through a host IO instance and
// returns root-relative candidates carrying host-issued refs. This wrapper
// resolves those refs back to the path and keeps the host-only facts for the
// registry's stat fence.

import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { AppPluginPermission } from '../../shared/app-plugins/permissions.js'
import type { TranscriptRootId } from '../../shared/transcript-importers.js'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type {
  PluginTranscriptImporterHandler,
  TranscriptCandidate,
  TranscriptIO,
} from '../../shared/transcript-importers.js'
import { createTranscriptIO, type HostTranscriptIO } from './io.js'
import type { NativeSessionEvent } from '../providers/native/vocabulary/session-event.js'
import type { TranscriptImporterAdapter, TranscriptImporterCandidate } from './types.js'

interface PluginRecord {
  candidate: TranscriptCandidate
  io: TranscriptIO
}

/** The only surface a plugin is allowed to touch. `resolve` / `dispose` are
 *  host-internal: exposing the HostTranscriptIO object would leak absolute
 *  paths and let a plugin invalidate another scan. */
function pluginFacingIo(host: HostTranscriptIO): TranscriptIO {
  return {
    walk: (root, opts) => host.walk(root, opts),
    read: (file, opts) => host.read(file, opts),
  }
}

function matchesCwd(candidateCwd: string, queryCwd: string | undefined, isWindows: boolean): boolean {
  if (!queryCwd) return true
  const normalizeCwd = (p: string): string => normalize(isWindows ? p.toLowerCase() : p).normalize('NFC')
  return normalizeCwd(candidateCwd) === normalizeCwd(queryCwd)
}

export function createPluginTranscriptAdapter(opts: {
  id: string
  title: LocalizedText
  format: string
  pluginId: string
  roots: TranscriptRootId[]
  adoptOnResume: boolean
  handler: PluginTranscriptImporterHandler
  rootPaths: Partial<Record<TranscriptRootId, string>>
  assertPermission?: (permission: AppPluginPermission) => void
  isWindows?: boolean
}): TranscriptImporterAdapter {
  let io: HostTranscriptIO | undefined
  let records = new Map<string, PluginRecord>()

  const ensureIo = (): HostTranscriptIO => {
    if (!io) {
      // Only the roots this manifest declared are reachable through this
      // plugin's IO; the host may know other roots for other importers.
      const roots = Object.fromEntries(
        opts.roots
          .map((id) => [id, opts.rootPaths[id]] as const)
          .filter((entry): entry is readonly [TranscriptRootId, string] => typeof entry[1] === 'string'),
      )
      io = createTranscriptIO({ roots, assertPermission: opts.assertPermission })
    }
    return io
  }

  const guard = (permission: AppPluginPermission): void => opts.assertPermission?.(permission)

  const toHostCandidate = (candidate: TranscriptCandidate, sourceIo: HostTranscriptIO): TranscriptImporterCandidate | undefined => {
    if (typeof candidate.ref !== 'string' || candidate.ref.length === 0) return undefined
    if (typeof candidate.sourceId !== 'string' || candidate.sourceId.length === 0) return undefined
    if (typeof candidate.cwd !== 'string' || !isAbsolute(candidate.cwd)) return undefined
    if (typeof candidate.updatedAt !== 'number' || !Number.isFinite(candidate.updatedAt)) return undefined
    if (typeof candidate.bytes !== 'number' || !Number.isFinite(candidate.bytes) || candidate.bytes < 0) return undefined
    if (typeof candidate.mtimeMs !== 'number' || !Number.isFinite(candidate.mtimeMs)) return undefined
    const record = sourceIo.resolve(candidate.ref)
    if (!record) return undefined
    return {
      sourceId: candidate.sourceId,
      ...(typeof candidate.title === 'string' && candidate.title ? { title: candidate.title } : {}),
      cwd: candidate.cwd,
      updatedAt: record.info.mtimeMs,
      ...(typeof candidate.preview === 'string' && candidate.preview ? { preview: candidate.preview } : {}),
      bytes: record.info.bytes,
      mtimeMs: record.info.mtimeMs,
      absolutePath: record.path,
    }
  }

  const remember = (host: TranscriptImporterCandidate, candidate: TranscriptCandidate, pluginIo: TranscriptIO): void => {
    // Host-issued record id: the plugin's own file ref is only an IO handle
    // and may be reused across candidates, so it must not become a conversion
    // key. The registry uses this opaque id for the later convert call.
    const sourceRef = randomUUID()
    records.set(sourceRef, { candidate, io: pluginIo })
    host.sourceRef = sourceRef
  }

  return {
    id: opts.id,
    title: opts.title,
    format: opts.format,
    pluginId: opts.pluginId,
    roots: opts.roots,
    adoptOnResume: opts.adoptOnResume,

    async scan(query) {
      guard('sessions.transcript.read')
      io?.dispose()
      records = new Map()
      const sourceIo = ensureIo()
      const scanIo = pluginFacingIo(sourceIo)
      const scanned = await opts.handler.scan(scanIo)
      const best = new Map<string, { host: TranscriptImporterCandidate; candidate: TranscriptCandidate }>()
      for (const candidate of scanned) {
        const host = toHostCandidate(candidate, sourceIo)
        if (!host) continue
        if (!matchesCwd(host.cwd, query.cwd, opts.isWindows ?? process.platform === 'win32')) continue
        const prev = best.get(host.sourceId)
        if (!prev || host.mtimeMs > prev.host.mtimeMs) best.set(host.sourceId, { host, candidate })
      }
      const result: TranscriptImporterCandidate[] = []
      for (const { host, candidate } of best.values()) {
        remember(host, candidate, scanIo)
        result.push(host)
      }
      return result
    },

    async convert(candidate) {
      guard('sessions.transcript.import')
      const ref = candidate.sourceRef
      const record = ref ? records.get(ref) : undefined
      if (!record) return { ok: false, reason: 'unknown or stale plugin transcript ref' }
      const proposal = await opts.handler.convert(record.candidate, record.io)
      if (!proposal.ok) {
        return {
          ok: false,
          reason: proposal.reason,
          ...(proposal.index === undefined ? {} : { index: proposal.index }),
        }
      }
      // The registry re-validates every event against the neutral v3 allowlist
      // before this reaches publication.
      return {
        ok: true,
        events: proposal.events as NativeSessionEvent[],
        ...(proposal.warnings ? { warnings: proposal.warnings } : {}),
      }
    },

    async lookup(sourceId) {
      guard('sessions.transcript.read')
      const sourceIo = ensureIo()
      const lookupIo = pluginFacingIo(sourceIo)
      const candidate = await opts.handler.lookup?.(sourceId, lookupIo)
      if (!candidate) return undefined
      const host = toHostCandidate(candidate, sourceIo)
      if (!host) return undefined
      remember(host, candidate, lookupIo)
      return host
    },

    dispose() {
      io?.dispose()
      io = undefined
      records.clear()
    },
  }
}
