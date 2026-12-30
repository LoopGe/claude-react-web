import { SessionStore } from '../persistence.js'
import { SessionManager } from '../session-manager.js'
import { CliContext, CliError, CliGroup } from './types.js'
import { ParsedOptions, scalar } from './parser.js'
import { table } from './render.js'
import { collectStorageStats } from '../storage-stats.js'
import { formatBytes } from '../../shared/format.js'
import {
  compressNativeSessionLog,
  listSessionLogIds,
  type CompressSessionLogResult,
} from '../providers/native/session-log/compress.js'
import {
  STORAGE_STATS_MAX_TOP,
  parseStorageTop,
  type StorageCategoryKey,
  type StorageStatsSnapshot,
} from '../../shared/storage-stats.js'

async function buildManager(ctx: CliContext): Promise<SessionManager> {
  const store = new SessionStore({ stateDir: ctx.stateDir })
  await store.load()
  return new SessionManager({ store, stateDir: ctx.stateDir })
}

interface SessionShape {
  id: string
  title?: string
  model?: string
  cwd?: string
  messageCount: number
}

async function list(ctx: CliContext): Promise<unknown> {
  const sm = await buildManager(ctx)
  const sessions = sm.list().map((s) => ({
    id: s.id,
    title: s.title,
    model: s.model,
    cwd: s.cwd,
    messageCount: s.messageCount,
    createdAt: s.createdAt,
    lastActivityAt: s.lastActivityAt,
  }))
  sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  return { sessions }
}

async function del(ctx: CliContext, p: ParsedOptions): Promise<unknown> {
  const id = p.positionals[0]
  if (!p.yes) throw new CliError(`destructive: pass --yes to delete session ${id}`, 2)
  const store = new SessionStore({ stateDir: ctx.stateDir })
  await store.load()
  const sm = new SessionManager({ store, stateDir: ctx.stateDir })
  const exists = sm.list().some((s) => s.id === id)
  if (!exists) throw new CliError(`session not found: ${id}`, 1)
  await sm.delete(id)
  // sm.delete() only schedules the store's debounced flush; make the removal
  // durable before the process exits.
  await store.flush()
  return { ok: true, deleted: id }
}

const STORAGE_CATEGORY_LABELS: Record<StorageCategoryKey, string> = {
  sessionLog: 'session logs',
  hookTranscript: 'hook transcripts',
  transcriptSidecar: 'transcript sidecars',
  snapshots: 'file snapshots',
  taskResults: 'task results',
  taskOutputs: 'task outputs',
  sessionSidecars: 'session sidecars',
  attachments: 'attachments & uploads',
}

const DEFAULT_STORAGE_TOP = 10

interface CompressCliResult {
  results: CompressSessionLogResult[]
  totals: { compressed: number; skipped: number; failed: number; beforeBytes: number; afterBytes: number; savedBytes: number }
}

/** Compress legacy plaintext session logs to zstd frames (offline, under the
 *  per-session exclusive lease; sources are kept on failure). */
async function compress(ctx: CliContext, p: ParsedOptions): Promise<CompressCliResult> {
  const all = p.bools.all === true
  if (!all && p.positionals.length === 0) throw new CliError('pass one or more session ids or --all', 2)
  if (all && p.positionals.length > 0) throw new CliError('use either session ids or --all, not both', 2)
  const ids = all ? await listSessionLogIds(ctx.stateDir) : p.positionals
  const results: CompressSessionLogResult[] = []
  for (const id of ids) results.push(await compressNativeSessionLog(ctx.stateDir, id))
  const totals = { compressed: 0, skipped: 0, failed: 0, beforeBytes: 0, afterBytes: 0, savedBytes: 0 }
  for (const result of results) {
    if (result.status === 'compressed') {
      totals.compressed++
      totals.beforeBytes += result.beforeBytes ?? 0
      totals.afterBytes += result.afterBytes ?? 0
      totals.savedBytes += (result.beforeBytes ?? 0) - (result.afterBytes ?? 0)
    } else if (result.status === 'skipped') totals.skipped++
    else totals.failed++
  }
  return { results, totals }
}

/** Read-only conversation storage scan (never deletes or modifies files). */
async function storageStats(ctx: CliContext, p: ParsedOptions): Promise<StorageStatsSnapshot> {
  let top = DEFAULT_STORAGE_TOP
  const rawTop = scalar(p, 'top')
  if (rawTop !== undefined) {
    const parsed = parseStorageTop(rawTop)
    if (parsed === undefined) {
      throw new CliError(`invalid --top: ${rawTop} (expected an integer between 1 and ${STORAGE_STATS_MAX_TOP})`, 2)
    }
    top = parsed
  }
  const store = new SessionStore({ stateDir: ctx.stateDir })
  const metas = await store.load()
  return collectStorageStats({
    stateDir: ctx.stateDir,
    sessions: metas.map((m) => ({ id: m.id, title: m.title, cwd: m.cwd })),
    top,
  })
}

export const sessionsGroup: CliGroup = {
  name: 'sessions',
  summary: 'List, delete, and inspect persisted sessions',
  subcommands: [
    {
      name: 'list',
      usage: 'sessions list',
      description: 'List sessions (live + persisted).',
      parseSpec: {},
      run: (ctx) => list(ctx),
      render: (d) => {
        const r = d as { sessions: SessionShape[] }
        return table(['id', 'title', 'model', 'cwd', 'messages'],
          r.sessions.map((s) => [s.id, s.title ?? '', s.model ?? '', s.cwd ?? '', String(s.messageCount)]))
      },
    },
    {
      name: 'stats',
      usage: 'sessions stats [--top N]',
      description: 'Read-only breakdown of conversation storage on disk.',
      parseSpec: { string: ['top'] },
      run: (ctx, p) => storageStats(ctx, p),
      render: (d) => {
        const snap = d as StorageStatsSnapshot
        const lines: string[] = []
        lines.push(
          `Storage total: ${formatBytes(snap.totals.bytes)} · ${snap.totals.sessions} session(s) · ${snap.totals.files} file(s)`,
        )
        lines.push('')
        lines.push(table(
          ['category', 'size', 'files'],
          snap.categories.map((c) => [STORAGE_CATEGORY_LABELS[c.key], formatBytes(c.bytes), String(c.files)]),
        ))
        lines.push('')
        lines.push(`Top ${snap.sessions.length} session(s) by attributable storage:`)
        if (snap.sessions.length === 0) {
          lines.push('  (none)')
        } else {
          lines.push(table(
            ['id', 'title', 'cwd', 'size'],
            snap.sessions.map((s) => [s.id, s.title ?? '', s.cwd ?? '', formatBytes(s.bytes)]),
          ))
        }
        if (snap.sessionsTruncated) {
          lines.push(`(${snap.sessions.length} of ${snap.sessionCount} sessions shown; pass --top to see more)`)
        }
        if (snap.warnings.length > 0) lines.push(`Warnings: ${snap.warnings.join(', ')}`)
        return lines.join('\n')
      },
    },
    {
      name: 'compress',
      usage: 'sessions compress <id...> | --all',
      description: 'Compress legacy plaintext session logs to zstd frames (lossless, offline).',
      parseSpec: { boolean: ['all'] },
      run: (ctx, p) => compress(ctx, p),
      render: (d) => {
        const { results, totals } = d as CompressCliResult
        const lines = results.map((result) => {
          if (result.status === 'compressed') {
            return `compressed ${result.id}: ${formatBytes(result.beforeBytes ?? 0)} → ${formatBytes(result.afterBytes ?? 0)}`
          }
          return `${result.status} ${result.id}${result.reason ? `: ${result.reason}` : ''}`
        })
        lines.push(
          `Compressed ${totals.compressed} log(s): ${formatBytes(totals.beforeBytes)} → ${formatBytes(totals.afterBytes)} ` +
          `(saved ${formatBytes(Math.max(0, totals.savedBytes))}); skipped ${totals.skipped}, failed ${totals.failed}`,
        )
        return lines.join('\n')
      },
      exitCode: (d) => ((d as CompressCliResult).totals.failed > 0 ? 1 : 0),
    },
    {
      name: 'delete',
      usage: 'sessions delete <id> --yes',
      description: 'Delete a session.',
      parseSpec: { minPositional: 1, maxPositional: 1 },
      run: (ctx, p) => del(ctx, p),
      render: (d) => `deleted session ${(d as { deleted: string }).deleted}`,
    },
  ],
}
