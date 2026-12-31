// SessionCatalogService — read-side catalog, history/search, import and debug queries.
//
// Owns list/get/info facades over live sessions + persisted metas, resumable
// and transcript-import listing/import, history page/search, subagent transcript
// reads, debug snapshots and tasklist projections. Explicit deps + host
// callbacks only; never imports SessionManager or the pump loop.

import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { MessageSearchHit } from '../shared/search-results.js'
import { extractMessageSearchSegments } from '../shared/search/extract.js'
import { findRanges } from '../shared/search/match.js'
import { countMessageSearchMatches, locateMessageSearchMatch } from '../shared/search/segments.js'
import { isTranscriptHiddenToolName } from '../shared/present.js'
import type { ImportableTranscriptsResponse, TranscriptImportResponse } from '../shared/transcript-importers.js'
import { sameCwd } from './cwd-equality.js'
import { HttpError } from './errors.js'
import { isSafeSessionId } from './history-reader.js'
import type { HistoryEntry, HistoryPage } from './history-reader.js'
import { countQueuedUserTurns } from './history-utils.js'
import { createLogger } from './log.js'
import { McpConfigStore } from './mcp-config.js'
import { SessionStore } from './persistence.js'
import { hasNativeSessionLog, loadNativeSessionLog } from './providers/native/session-log/log.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { AgentProvider } from './providers/types.js'
import { isTransientTerminatedReason } from './session-info-projection.js'
import type { SessionMeta } from './session-meta.js'
import type { DebugSessionDetail, DebugSessionSummary, FirstPartyToolServerStatus, GlobalSessionEvent, ResumableSession, Session, SessionActivity, SessionCliDiagnostics, SessionInfo } from './session-types.js'
import { SteeredStore, spliceSteeredIntoPage } from './steered-store.js'
import { deriveTaskListForSession } from './tasklist-state.js'
import type { TasklistSource } from './tasklist-state.js'
import { publishTranscriptLog } from './transcript-importers/publish.js'
import { TranscriptImporterRegistry } from './transcript-importers/registry.js'

const log = createLogger('session')

const CONTEXT_USAGE_MISMATCH_RATIO = 1.5

function clampSearchLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return 30
  return Math.max(1, Math.min(Math.floor(value as number), 100))
}

function messageUuid(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const uuid = (message as { uuid?: unknown }).uuid
  return typeof uuid === 'string' ? uuid : undefined
}

function messageType(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const type = (message as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function buildSnippet(text: string, query: string, maxLength = 180): string {
  const range = findRanges(text, query)[0]
  if (!range) return text.length > maxLength ? `${text.slice(0, maxLength - 3).trimEnd()}...` : text

  const context = Math.max(24, Math.floor((maxLength - (range.end - range.start)) / 2))
  let start = Math.max(0, range.start - context)
  let end = Math.min(text.length, range.end + context)

  const leftBreak = text.lastIndexOf('\n', range.start)
  if (leftBreak >= 0 && leftBreak > start) start = leftBreak + 1
  const rightBreak = text.indexOf('\n', range.end)
  if (rightBreak >= 0 && rightBreak < end) end = rightBreak

  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) snippet = `...${snippet}`
  if (end < text.length) snippet = `${snippet}...`
  return snippet
}

/** Snapshot fields that come straight from the public `SessionInfo`. */
function debugSummaryFromInfo(
  i: SessionInfo,
): Omit<DebugSessionSummary, 'pendingTurns' | 'pendingPermissions' | 'queuedInputs' | 'firstPartyErrors'> {
  return {
    id: i.id,
    title: i.title,
    phase: i.terminated ? 'terminated' : i.running ? 'live' : 'dormant',
    terminatedReason: i.terminatedReason,
    cwd: i.cwd,
    provider: i.provider,
    model: i.model,
    permissionMode: i.permissionMode,
    running: i.running,
    terminated: i.terminated,
    slept: i.slept,
    subscribers: i.subscribers,
    messageCount: i.messageCount,
    gitStartSha: i.gitStartSha,
  }
}

/** Project a ring frame to routing metadata only — never the body. */
function projectHistoryFrame(m: SDKMessage): DebugSessionDetail['historyTail'][number] {
  const r = m as {
    type?: string
    subtype?: string
    uuid?: string
    parent_tool_use_id?: string | null
    receivedAt?: number
    consumedAt?: number
  }
  return {
    type: r.type ?? 'unknown',
    subtype: r.subtype,
    uuid: r.uuid,
    parentToolUseId: r.parent_tool_use_id ?? undefined,
    receivedAt: r.receivedAt,
    consumedAt: r.consumedAt,
  }
}

/** Compare the pump-cached LiteContextUsage against the CLI's live rich
 *  breakdown for debugSession's `contextUsageMismatch` flag. True only when
 *  BOTH readings carry a positive totalTokens, the cached snapshot is NOT
 *  degraded (a degraded snapshot is the pump's deliberate input-only
 *  estimate for a corrupt turn — it self-declares as an approximation, not a
 *  lie), and they diverge by more than CONTEXT_USAGE_MISMATCH_RATIO in
 *  either direction. Missing/unparseable readings compare as false: absence
 *  is not evidence of a lie. */
function debugContextUsageMismatch(
  cached: import('./session-pump.js').LiteContextUsage | null,
  live: unknown,
): boolean {
  const cachedTotal = cached?.totalTokens
  const liveTotal = (live as { totalTokens?: unknown } | null | undefined)?.totalTokens
  if (
    cached?.degraded
    || typeof cachedTotal !== 'number' || !Number.isFinite(cachedTotal) || cachedTotal <= 0
    || typeof liveTotal !== 'number' || !Number.isFinite(liveTotal) || liveTotal <= 0
  ) {
    return false
  }
  return Math.max(cachedTotal, liveTotal) / Math.min(cachedTotal, liveTotal) > CONTEXT_USAGE_MISMATCH_RATIO
}

export interface SessionCatalogDeps {
  providers: ProviderRegistry
  transcriptImporters: TranscriptImporterRegistry
  steeredStore: SteeredStore
  store: () => SessionStore | undefined
  mcpStore: () => McpConfigStore | undefined
  defaultProvider: () => string
  readProviderHistoryPage: (
    providerName: string,
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number },
  ) => Promise<HistoryPage>
  liveSessions: () => Iterable<Session>
  getLiveSession: (id: string) => Session | undefined
  hasLiveSession: (id: string) => boolean
  hasDeferredPublication: (id: string) => boolean
  info: (s: Session) => SessionInfo
  infoFromMeta: (meta: SessionMeta) => SessionInfo
  broadcastGlobal: (ev: GlobalSessionEvent) => void
  pendingPermissionCount: (s: Session | undefined) => number
  runOpLock: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  getCachedContextUsage: (id: string) => import('./session-pump.js').LiteContextUsage | null
  contextUsageOrNull: (id: string) => Promise<unknown>
  getDiagnostics: (id: string) => Promise<SessionCliDiagnostics>
  toolServerStatus: (id: string) => FirstPartyToolServerStatus[]
  getGlobalMcpServerNames: () => string[]
}

/** Merged main + subagent transcript ring sorted by arrival time; snapshots
 *  (getHistory), fork/discard seeds, and the compact summarizer input all go
 *  through it, preserving the exact ordering contract the old single mixed
 *  ring had. */
export function mergedSessionHistory(s: Session): SDKMessage[] {
  return [...s.runtime.transcript.history, ...s.runtime.transcript.subagentHistory].sort(
    (a, b) =>
      ((a as { receivedAt?: number }).receivedAt ?? 0) -
      ((b as { receivedAt?: number }).receivedAt ?? 0),
  )
}

export class SessionCatalogService {
  constructor(private readonly deps: SessionCatalogDeps) {}

  get(id: string): SessionInfo {
    const live = this.deps.getLiveSession(id)
    if (live) return this.deps.info(live)
    const meta = this.deps.store()?.get(id)
    if (meta) return this.deps.infoFromMeta(meta)
    throw new HttpError(404, `session ${id} not found`)
  }

  /** List sessions: everything currently live + everything in the store
   *  that isn't live (as "hibernated" entries). */
  list(): SessionInfo[] {
    const out: SessionInfo[] = []
    const seen = new Set<string>()
    for (const s of this.deps.liveSessions()) {
      if (this.deps.hasDeferredPublication(s.meta.id)) continue
      out.push(this.deps.info(s))
      seen.add(s.meta.id)
    }
    if (this.deps.store()) {
      for (const meta of this.deps.store()!.list()) {
        if (seen.has(meta.id) || this.deps.hasDeferredPublication(meta.id)) continue
        out.push(this.deps.infoFromMeta(meta))
      }
    }
    // Most recent activity first — matches the old behaviour of live-only
    // sessions sitting at the top while the user works on them.
    out.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    return out
  }

  /** Coarse per-session activity snapshot for host-side watchers (App Plugin
   *  background code that must NOT see the transcript). One entry per live
   *  session carrying the lifecycle + usage signals a polling plugin needs to
   *  pick an idle candidate — `pendingTurns`/`pendingPermissions` to skip
   *  working sessions, `historyLength` to skip thin ones, `lastActivityAt`
   *  for the idle clock. */
  listActivity(): SessionActivity[] {
    const out: SessionActivity[] = []
    for (const s of this.deps.liveSessions()) {
      if (this.deps.hasDeferredPublication(s.meta.id)) continue
      const isWorking = s.runtime.turn.running && s.runtime.turn.pendingTurns > 0
      out.push({
        sessionId: s.meta.id,
        provider: s.meta.provider,
        cwd: s.meta.cwd,
        model: s.meta.model,
        running: s.runtime.turn.running,
        terminated: s.meta.terminated,
        slept: s.meta.slept,
        pendingTurns: s.runtime.turn.pendingTurns,
        pendingPermissions: this.deps.pendingPermissionCount(s),
        lastActivityAt: s.meta.lastActivityAt,
        workingSince: isWorking ? s.runtime.turn.workingSince : undefined,
        historyLength: s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length,
      })
    }
    return out
  }

  /** List sessions resumable from disk via the SDK's `listSessions()`.
   *
   *  Unlike `list()` (which only knows about sessions THIS app created /
   *  persisted), this scans `~/.claude/projects/` for every transcript —
   *  including sessions the `claude` CLI created directly in the same
   *  project dirs, which never appear in our sidebar. That's the whole
   *  point of the /resume picker.
   *
   *  Each result is annotated against our live + persisted state:
   *    - `known`      — already in our store or in memory
   *    - `running`    — has a live Query right now
   *    - `terminated` — we've marked it un-resumable (e.g. transcript gone)
   *
   *  `dir` scopes to a project directory (and its worktrees); omit for all
   *  projects. Sorted newest-first by `lastModified`. SDK errors degrade to
   *  an empty list (mirrors hasSdkTranscript's fail-soft style). */
  async listResumable(opts?: { dir?: string }): Promise<ResumableSession[]> {
    const mapped: ResumableSession[] = []
    for (const provider of this.deps.providers.list()) {
      if (!provider.listResumable) continue
      let raw: ResumableSession[]
      try {
        raw = await provider.listResumable(opts)
      } catch (err) {
        log.warn(`[session-manager] listResumable(${provider.name}) threw:`, err)
        continue
      }
      for (const s of raw) {
        const live = this.deps.getLiveSession(s.sessionId)
        const meta = this.deps.store()?.get(s.sessionId)
        const providerName = s.provider ?? live?.meta.provider ?? meta?.provider ?? provider.name
        if (live && live.meta.provider !== providerName) continue
        if (!live && meta?.provider && meta.provider !== providerName) continue
        const terminated = live?.meta.terminated ?? meta?.terminated ?? false
        // A session this app already knows shows a REAL title, not the SDK's
        // disk-derived display title — that one prefers the LAST user
        // prompt, so the /resume picker read every untitled session as "the
        // latest question". Precedence: the on-disk customTitle (a CLI-side
        // /rename must not be masked by our stored title — app-side renames
        // mirror INTO the transcript, so it's the freshest of the two), then
        // this app's own known title. There is NO derived fallback: untitled
        // sessions carry no title at all here (the provider's toResumable no
        // longer derives one from firstPrompt/summary either) — the picker
        // labels untitled rows itself from `firstPrompt` as a display-only
        // preview, and the sidebar falls back to the id prefix.
        const knownTitle = s.customTitle ?? live?.meta.title ?? meta?.title
        mapped.push({
          ...s,
          ...(knownTitle ? { title: knownTitle } : {}),
          provider: providerName,
          known: !!live || !!meta,
          running: !!live && live.runtime.turn.running,
          terminated,
          // Transient-terminated (crash / query error): the server's
          // resume() will still attempt it, so let the picker offer retry.
          canRetryResume:
            terminated &&
            isTransientTerminatedReason(live?.meta.terminatedReason ?? meta?.terminatedReason),
        })
      }
    }
    mapped.sort((a, b) => b.lastModified - a.lastModified)
    return mapped
  }

  /** List external transcripts the active host importers can see. T0 has one
   *  first-party adapter (Claude CLI); rows carry an opaque ref and never a
   *  filesystem path. Per-importer failures are returned as diagnostics. */
  async listImportableTranscripts(opts?: { dir?: string }): Promise<ImportableTranscriptsResponse> {
    const scanned = await this.deps.transcriptImporters.scan({ cwd: opts?.dir })
    if (!this.deps.store()) return scanned
    // A row this app already knows is not importable (the native log is the
    // successor). Dedupe by source id and let the native/sidebar row win.
    return {
      ...scanned,
      sessions: scanned.sessions.filter((s) => !this.deps.store()?.get(s.sourceId) && !this.deps.hasLiveSession(s.sourceId)),
    }
  }

  /** Native-log presence/completeness for an import target. A torn log is
   *  reportable as `hasLog` without a complete event count, which is exactly
   *  the case the publisher may rebuild from an intact external source. */
  private async nativeImportState(id: string): Promise<{ hasLog: boolean; completeEvents?: number }> {
    const stateDir = this.deps.store()?.getDir() ?? ''
    const hasLog = await hasNativeSessionLog(stateDir, id)
    if (!hasLog) return { hasLog: false }
    try {
      const snapshot = await loadNativeSessionLog(stateDir, id)
      if (snapshot && snapshot.totalBytes === snapshot.completeBytes) {
        return { hasLog: true, completeEvents: snapshot.neutralEvents?.length ?? 0 }
      }
    } catch {
      // corrupt/torn log: hasLog stays true, completeEvents stays undefined.
    }
    return { hasLog: true }
  }

  /** Import one scanned external transcript as a native v3 session.
   *
   *  The importer only proposes events; this method owns identity, collision
   *  checks, validation/publication and meta commit. The per-id op lock keeps
   *  two concurrent imports from racing the same target. A source changed
   *  after scan is refused by the registry's fresh stat. */
  async importTranscript(input: { importerId: string; ref: string }): Promise<TranscriptImportResponse> {
    const proposal = await this.deps.transcriptImporters.import(input)
    if (!proposal.ok) return proposal
    const { targetId, cwd, title, updatedAt, events } = proposal
    if (!isSafeSessionId(targetId)) return { ok: false, reason: `unsafe session id: ${targetId}` }
    if (this.deps.store()?.get(targetId)) {
      const state = await this.nativeImportState(targetId)
      if (state.completeEvents !== undefined) {
        return { ok: true, status: 'alreadyImported', sessionId: targetId, events: state.completeEvents }
      }
      // A torn native log may be rebuilt; a meta with no log at all is an
      // existing session, not an import target.
      if (!state.hasLog) return { ok: false, reason: `a session with id '${targetId}' already exists` }
    }
    return this.deps.runOpLock(targetId, async () => {
      // Re-check inside the lock: a create/resume may have won since the
      // optimistic check above.
      if (this.deps.store()?.get(targetId)) {
        const state = await this.nativeImportState(targetId)
        if (state.completeEvents !== undefined) {
          return { ok: true, status: 'alreadyImported', sessionId: targetId, events: state.completeEvents }
        }
        if (!state.hasLog) return { ok: false, reason: `a session with id '${targetId}' already exists` }
      }
      if (!this.deps.store()) return { ok: false, reason: 'session store unavailable' }
      const published = await publishTranscriptLog({
        stateDir: this.deps.store()!.getDir(),
        id: targetId, cwd, events, tempSuffix: '.importing',
      })
      if (published.status === 'refused') return { ok: false, reason: published.reason }
      const now = Date.now()
      const meta = {
        id: targetId,
        provider: 'native',
        createdAt: updatedAt || now,
        lastActivityAt: updatedAt || now,
        cwd,
        ...(title ? { title } : {}),
        messageCount: 0,
        terminated: false,
        // The source file's existence proves at least one completed turn; the
        // native reader's no_data guard requires a non-null value.
        lastTurnAt: updatedAt || now,
        // Own-list semantics, matching adoptDiskSession: record the current
        // global MCP set so a re-spawn carries this selection, not a future set.
        mcpServerNames: this.deps.getGlobalMcpServerNames(),
      }
      this.deps.store()!.upsert(meta)
      const info = this.deps.infoFromMeta(meta)
      this.deps.broadcastGlobal({ kind: 'update', session: info })
      return {
        ok: true as const,
        status: published.status === 'already' ? 'alreadyImported' as const : 'imported' as const,
        sessionId: targetId,
        events: events.length,
      }
    })
  }

  /** Snapshot of the in-memory message history for a live session.
   *  Returns null for dormant (not-in-memory) sessions. */
  getHistory(id: string): SDKMessage[] | null {
    const s = this.deps.getLiveSession(id)
    return s ? mergedSessionHistory(s) : null
  }

  /** Offset-paginated read of a session's FULL transcript from disk, used by
   *  the frontend to lazy-load messages evicted from the in-memory ring.
   *  Works for dormant sessions too — reads the JSONL directly and does not
   *  require the session to be live. The session must exist in the store
   *  (404 otherwise); a session that never wrote a transcript returns an
   *  empty page. */
  async getHistoryPage(
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number },
  ): Promise<HistoryPage> {
    // Require the session to be known (live or persisted) so we don't serve
    // arbitrary uuids off disk.
    const live = this.deps.getLiveSession(id)
    const meta = this.deps.store()?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, 'session not found')
    }
    let page = await this.deps.readProviderHistoryPage(live?.meta.provider ?? meta?.provider ?? this.deps.defaultProvider(), id, opts)
    // Mid-run steering 回放拼接（spec §8.2）：steered 消息不在 CLI JSONL 里
    // （additionalContext 落盘为不可渲染的 attachment），sidecar 是它唯一的
    // 磁盘回放来源——按 steeredAt 时间戳拼进页面。splice 自带去重规则
    // （requeued/withdrawn 跳过；比页内最新还新跳过）。
    const steered = await this.deps.steeredStore.load(id)
    if (steered && steered.length > 0) {
      page = spliceSteeredIntoPage(page, steered)
    }
    return page
  }

  async searchMessages(
    query: string,
    opts: { limit?: number; sessionId?: string; cwd?: string } = {},
  ): Promise<MessageSearchHit[]> {
    const q = query.trim()
    if (q.length < 2) return []
    const limit = clampSearchLimit(opts.limit)
    // `sessionId` narrows to one session; `cwd` narrows to sessions spawned in
    // that directory (first-party history-tools `sameCwdOnly`) — compared via
    // canonical paths so symlinked spellings of the same dir still match.
    let sessions = this.list()
    if (opts.sessionId != null) sessions = sessions.filter((s) => s.id === opts.sessionId)
    if (opts.cwd != null) {
      const wanted = opts.cwd
      const kept = []
      for (const s of sessions) {
        if (await sameCwd(s.cwd, wanted)) kept.push(s)
      }
      sessions = kept
    }

    // Search sessions in parallel with a concurrency cap to avoid
    // overwhelming the filesystem or event loop.
    const CONCURRENCY = 10
    const allHits: MessageSearchHit[] = []
    const attachmentOnlyHits = new Set<MessageSearchHit>()
    let idx = 0
    const searchSession = async (info: SessionInfo) => {
      const live = this.deps.getLiveSession(info.id)
      const meta = this.deps.store()?.get(info.id)
      const providerName = live?.meta.provider ?? meta?.provider ?? info.provider ?? this.deps.defaultProvider()
      const provider = this.deps.providers.get(providerName)
      if (!provider.readHistoryEntries) return

      let entries: HistoryEntry[]
      try {
        entries = await provider.readHistoryEntries(info.id)
      } catch (err) {
        log.warn(`[session-manager] searchMessages(${info.id}) history read failed:`, err)
        return
      }

      // Transcript-hidden tool calls (Present — see isTranscriptHiddenToolName)
      // render no card, so their successful results must not match a search.
      // Collect the ids up front: the result frame does not carry the tool
      // name, and entries arrive in log order (tool_use precedes its result).
      const hiddenToolUseIds = new Set<string>()
      for (const entry of entries) {
        const content = (entry.message as { type?: unknown; message?: { content?: unknown } } | null)?.message?.content
        if (!Array.isArray(content)) continue
        for (const block of content as Array<{ type?: unknown; id?: unknown; name?: unknown }>) {
          if (block?.type !== 'tool_use' || !isTranscriptHiddenToolName(block.name)) continue
          if (typeof block.id === 'string') hiddenToolUseIds.add(block.id)
        }
      }

      let sessionMatchOrdinal = 0
      for (const entry of entries) {
        const segments = extractMessageSearchSegments(entry.message as SDKMessage, hiddenToolUseIds)
        const matchCount = countMessageSearchMatches(segments, q)
        if (matchCount === 0) continue
        const first = locateMessageSearchMatch(segments, q, 0)
        if (first === null) continue
        const matchOrdinal = sessionMatchOrdinal
        sessionMatchOrdinal += matchCount
        const uuid = messageUuid(entry.message)
        const hit: MessageSearchHit = {
          id: `${info.id}:${uuid ?? entry.index}`,
          sessionId: info.id,
          sessionTitle: info.title,
          cwd: info.cwd,
          messageUuid: uuid ?? String(entry.index),
          messageIndex: entry.index,
          messageType: messageType(entry.message),
          snippet: buildSnippet(segments[first.segmentIndex].text, q),
          matchCount,
          matchOrdinal,
          messageMatchOrdinal: 0,
          lastModified: info.lastTurnAt ?? info.lastActivityAt,
        }
        const attachmentMatchCount = countMessageSearchMatches(
          segments.filter((segment) => segment.type === 'attachment'),
          q,
        )
        if (attachmentMatchCount === matchCount) attachmentOnlyHits.add(hit)
        allHits.push(hit)
      }
    }

    // Run up to CONCURRENCY searches in parallel.
    const workers: Promise<void>[] = []
    const next = async (): Promise<void> => {
      while (idx < sessions.length) {
        const i = idx++
        await searchSession(sessions[i])
      }
    }
    for (let w = 0; w < Math.min(CONCURRENCY, sessions.length); w++) {
      workers.push(next())
    }
    await Promise.all(workers)

    // Ordinary-text hits rank before attachment-name-only hits; recency is
    // preserved within each class, then the bounded result is truncated.
    allHits.sort((a, b) => Number(attachmentOnlyHits.has(a)) - Number(attachmentOnlyHits.has(b))
      || (b.lastModified ?? 0) - (a.lastModified ?? 0))
    return allHits.slice(0, limit)
  }

  readProviderHistoryPage(
    providerName: string,
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number },
  ): Promise<HistoryPage> {
    const provider = this.deps.providers.get(providerName)
    if (!provider.readHistoryPage) {
      throw new HttpError(501, `provider ${providerName} does not support history pagination`)
    }
    return provider.readHistoryPage(id, opts)
  }

  private subagentTranscriptContext(id: string): { provider: AgentProvider; meta: SessionMeta } {
    const meta = this.deps.getLiveSession(id)?.meta ?? this.deps.store()?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    const providerName = meta.provider ?? this.deps.defaultProvider()
    let provider: AgentProvider
    try {
      provider = this.deps.providers.get(providerName)
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) {
        throw new HttpError(501, `provider ${providerName} does not support subagent transcripts`)
      }
      throw err
    }
    if (!provider.capabilities.supportsSubagentTranscripts) {
      throw new HttpError(501, `provider ${providerName} does not support subagent transcripts`)
    }
    return { provider, meta }
  }

  private requireSubagentTranscriptReader(provider: AgentProvider): NonNullable<AgentProvider['subagentTranscripts']> {
    const reader = provider.subagentTranscripts
    if (!reader) {
      throw new HttpError(501, `provider ${provider.name} does not support subagent transcripts`)
    }
    return reader
  }

  private subagentTranscriptReader(id: string) {
    const { provider, meta } = this.subagentTranscriptContext(id)
    const reader = this.requireSubagentTranscriptReader(provider)
    return { reader, ref: { id, cwd: meta.cwd ?? '' } }
  }

  /** Resolve the provider that owns a session's standalone subagent data.
   *  Live state wins; after unload/restart the persisted provider and cwd are
   *  authoritative. This is also the source-selection seam for transcript
   *  subscriptions, so capability and missing-reader failures cannot be
   *  bypassed by that path. */
  resolveSubagentTranscriptProvider(id: string): AgentProvider {
    const { provider } = this.subagentTranscriptContext(id)
    this.requireSubagentTranscriptReader(provider)
    return provider
  }

  /** List subagent ids from the provider-owned transcript store. Read-only,
   *  works even mid-turn and without a live Query. */
  async listSubagents(id: string): Promise<string[]> {
    const { reader, ref } = this.subagentTranscriptReader(id)
    return reader.listSubagents(ref)
  }

  /** Read one standalone subagent transcript through the owning provider. */
  async readSubagentTranscript(id: string, agentId: string): Promise<unknown[]> {
    const { reader, ref } = this.subagentTranscriptReader(id)
    return reader.readTranscript(ref, agentId)
  }

  /** Dev-only (`appdebug`): plain-JSON overview of every session — live ones
   *  from their in-memory state, the rest (hibernated, from the store) with
   *  zeroed counters. */
  debugSessions(): DebugSessionSummary[] {
    const out: DebugSessionSummary[] = []
    for (const info of this.list()) {
      const s = this.deps.getLiveSession(info.id)
      out.push({
        ...debugSummaryFromInfo(info),
        pendingTurns: s?.runtime.turn.pendingTurns ?? 0,
        pendingPermissions: this.deps.pendingPermissionCount(s),
        queuedInputs: s ? countQueuedUserTurns(s.runtime.transcript.history) : 0,
        firstPartyErrors: s?.runtime.capabilities.firstPartyErrors,
      })
    }
    return out
  }

  /** Dev-only (`appdebug`): deep-dive one session. Reads internals that no
   *  other public surface exposes (withdrawnUuids, promptUuids, the task
   *  table) but projects the history ring to routing metadata only.
   *
   *  Resolves live OR dormant: `this.get(id)` is the public live-or-meta
   *  resolver (it throws 404 for an unknown id), while `this.require(id)`
   *  only ever resolves LIVE sessions and would 404 a store-backed one. The
   *  in-memory collections are empty for a dormant session and the four
   *  live-only sections are null — see the detail type. */
  async debugSession(id: string, historyLimit = 30): Promise<DebugSessionDetail> {
    const info = this.get(id)
    const s = this.deps.getLiveSession(id)
    // Capture the cached lens BEFORE the live round-trip: a busy subprocess
    // can stall contextUsageOrNull for seconds mid-turn, and sampling the
    // pump cache after that await could pair the OLD live reading with the
    // NEWER cached snapshot (or vice versa) — a mismatch flag computed from
    // two different instants. Both lenses must be sampled at call start.
    const cachedContextUsage = this.deps.getCachedContextUsage(id)
    const contextUsageLive = s ? await this.deps.contextUsageOrNull(id) : null
    return {
      ...debugSummaryFromInfo(info),
      pendingTurns: s?.runtime.turn.pendingTurns ?? 0,
      pendingPermissions: this.deps.pendingPermissionCount(s),
      queuedInputs: s ? countQueuedUserTurns(s.runtime.transcript.history) : 0,
      firstPartyErrors: s?.runtime.capabilities.firstPartyErrors,
      historyTail: (() => {
        if (!s) return []
        const limit = Math.max(0, historyLimit)
        // slice(-0) is slice(0) — the WHOLE array — so guard the empty case
        // rather than negating a zero.
        const tail = limit === 0 ? [] : mergedSessionHistory(s).slice(-limit)
        return tail.map(projectHistoryFrame)
      })(),
      withdrawnUuids: s ? [...s.runtime.dispatch.withdrawnUuids] : [],
      steeredInFlight: s ? [...s.runtime.dispatch.steeredInFlight.keys()] : [],
      promptUuids: (s?.runtime.dispatch.promptUuids ?? []).map((e) => ({ u: e.u, v: e.v })),
      tasks: (s ? [...s.runtime.tasks.tasks.values()] : []).map((t) => ({
        taskId: t.taskId,
        taskType: t.taskType,
        status: t.status,
        isBackgrounded: t.isBackgrounded,
        lastToolName: t.lastToolName,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
      })),
      // Live-only: all three need a running Query / a live Session, and none
      // of them is worth widening an existing endpoint's behavior for.
      cli: s ? await this.deps.getDiagnostics(id) : null,
      toolServers: s ? this.deps.toolServerStatus(id) : null,
      contextUsage: contextUsageLive,
      cachedContextUsage,
      contextUsageMismatch: debugContextUsageMismatch(cachedContextUsage, contextUsageLive),
    }
  }

  /** Full derived Task* checklist snapshot for one session (read side for
   *  the tasklist HTTP route). Transcript-derived — no live Query required.
   *  404 for unknown sessions (get throws); derive itself never throws
   *  (empty payload on failure). */
  async tasklistSnapshot(id: string): Promise<import('../shared/task-list.js').TasklistSnapshotPayload> {
    this.get(id)
    return deriveTaskListForSession(id, this.tasklistSource(id))
  }

  /** The provider's durable transcript source for the tasklist derive, or
   *  undefined for providers on the CLI JSONL path. Resolved from the live
   *  session or the persisted meta so DORMANT sessions derive too, then asked
   *  of the provider itself (method-gated — no provider-name branch). Shared
   *  with the broadcaster so the live WS snapshot and the HTTP read take one
   *  path. */
  tasklistSource(id: string): TasklistSource | undefined {
    const providerName = this.deps.getLiveSession(id)?.meta.provider ?? this.deps.store()?.get(id)?.provider ?? this.deps.defaultProvider()
    return this.deps.providers.get(providerName).tasklistSource?.(id)
  }
}
