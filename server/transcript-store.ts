/**
 * TranscriptStore — pure in-memory seq bookkeeping for one session's transcript.
 *
 * Semantics (load-bearing for Tasks 3/4/5):
 * - seq is append-stable and NEVER recycled: once allocated to a message it keeps
 *   its value across eviction (tombstoning), pagination, and re-hydration.
 * - record() dedups by uuid: repeating the same uuid (SDK echo / duplicate
 *   registration) returns the ORIGINAL seq instead of allocating a new one.
 * - window(before?) is an EXCLUSIVE upper bound: it returns the last `limit`
 *   non-tombstoned messages with seq < before, oldest-first. `before` omitted
 *   means the newest page (upper bound = headSeq). Tombstones are filtered out
 *   of the window but their seqs are not reused, so callers can page by seq
 *   safely across evictions. Pages DECLARE their span's tombstones (the
 *   `tombstones` field) so seq-window clients can treat them as frames that
 *   will never arrive instead of parking behind an unfillable hole.
 *   `totalCount` composition is the caller's job — this class only yields
 *   messages.
 * - reset() (=/clear) bumps `generation` and zeroes the seq space; indexes are
 *   cleared so stale uuid→seq mappings can never leak across generations.
 * - hydrate() reconciles in-memory indexes from persisted rows (Task 3 loads
 *   them; this class only restores state). headSeq becomes max(seq)+1.
 *
 * Entirely synchronous and in-memory — persistence (sidecar append/read) lives
 * in Task 3; node:fs is deliberately not touched here.
 */

export interface TranscriptRow extends SeqMessage {
  evicted: boolean
  human?: boolean
}

export interface SeqMessage {
  seq: number
  uuid: string | null
  msg: unknown
}

export interface TranscriptWindow {
  generation: number
  /** 已分配的最大 seq + 1（下一条的 seq） */
  headSeq: number
  /** 本页第一条的 seq */
  startIndex: number
  hasMore: boolean
  /** 不含墓碑，chronological */
  messages: SeqMessage[]
  /** 本页覆盖 span [startIndex, before|headSeq) 内被墓碑化的 seq —— 永远
   *  不会到达的帧。客户端 seq-window 的连续性检查据此跳过它们（interrupt
   *  撤回与 result 帧的 seq 竞态：撤回先至，后续帧落在墓碑之上，若无此
   *  声明会被判跳号而永久 park）。 */
  tombstones: number[]
}

export interface HydrateRow {
  seq: number
  uuid: string | null
  evicted?: boolean
  msg?: unknown
  /** Persisted human-ness of a tombstone row. Only meaningful when `evicted`
   *  and `msg` is absent (a hydrated tombstone has no message to inspect);
   *  undefined = unknown (legacy sidecar), which must NOT advance the outline
   *  response cursor. */
  human?: boolean
  /** When set, register this row's uuid against this OTHER seq instead of
   *  its own. foldSidecarRows uses it for a healed whole-message duplicate:
   *  the duplicate's seq is tombstoned, but its original uuid must still
   *  resolve to the covering frame for uuid-anchored reads
   *  (/messages?aroundUuid, /history?beforeUuid). */
  aliasToSeq?: number
}

interface InternalEntry extends SeqMessage {
  evicted?: boolean
  human?: boolean
}

import { imagePayloadOfMessage, isHumanUserMessage } from '../shared/user-frames.js'
import { assistantMessageShapeOf } from '../shared/assistant-message.js'

export class TranscriptStore {
  readonly sessionId: string
  generation = 0
  private nextSeq = 0
  private messages = new Map<number, InternalEntry>()
  private uuidToSeq = new Map<string, number>()
  /** response id → seqs of its rows, for the coverage projection
   *  (assistantMessageBlocksOf). Kept separately from uuidToSeq because a
   *  multi-content-block assistant message's frames share one response id
   *  but carry distinct uuids (derived per block on the live stream,
   *  original on disk). A response id that was ever recorded is "known",
   *  which keeps a retracted message's disk copy from being re-appended (its
   *  original uuid never matches the tombstoned derived uuids). Used by
   *  reconcile's whole-message coverage check only. */
  private assistantMessageSeqs = new Map<string, Set<number>>()
  /** Bumped whenever a message is newly tombstoned. Search caches use it to
   *  invalidate an index whose rows may still describe an evicted message.
   *  DURABLE + monotonic (spec §8.3): hydrate() restores it from the count of
   *  committed tombstone rows (append-only, never decreases across rehydrate),
   *  so a reconnecting client detects a missed eviction even after a server
   *  restart — not a process-local zeroable counter. */
  private tombsEpoch = 0

  get tombstoneEpoch(): number {
    return this.tombsEpoch
  }

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  get headSeq(): number {
    return this.nextSeq
  }

  /** Count image blocks and base64 bytes retained by this store, including
   *  tombstoned entries (their msg objects are still held). */
  imagePayload(): { images: number; bytes: number } {
    let images = 0
    let bytes = 0
    for (const entry of this.messages.values()) {
      const payload = imagePayloadOfMessage(entry.msg)
      images += payload.images
      bytes += payload.bytes
    }
    return { images, bytes }
  }

  /** 非墓碑消息总数（getTranscriptWindow 的 totalCount 组装输入；墓碑占用的
   *  seq 不计入——分页走 seq 空间，滚动比例才需要这个"可见"计数）。 */
  get visibleCount(): number {
    let n = 0
    for (const entry of this.messages.values()) {
      if (!entry.evicted) n++
    }
    return n
  }

  /** pump 路径：为一条可渲染消息分配 seq 并登记。uuid 重复调用（SDK echo）返回原 seq。
   *  `msg` 挂在登记条目上（Task 3 的 recordTranscriptMessage 传入 live wire 对象；
   *  hydrate 路径的 msg 来自 sidecar 行），供 messageAt()/window() 读出。 */
  record(uuid: string | null, msg?: unknown): number {
    if (uuid !== null) {
      const existing = this.uuidToSeq.get(uuid)
      if (existing !== undefined) return existing
      this.uuidToSeq.set(uuid, this.nextSeq)
    }
    const seq = this.nextSeq++
    this.messages.set(seq, { seq, uuid, msg })
    this.indexAssistantMessage(seq, msg)
    return seq
  }

  /** One transcript row as the session outline fold consumes it. `human`
   *  distinguishes a tombstoned human prompt from a tombstoned tool/assistant
   *  row: a hydrated tombstone carries the persisted flag, a live one is
   *  derived from the retained msg. undefined = unknown (legacy file). */
  forEachRow(cb: (row: TranscriptRow) => void): void {
    for (let seq = 0; seq < this.nextSeq; seq++) {
      const entry = this.messages.get(seq)
      if (!entry) continue
      cb({
        seq,
        uuid: entry.uuid,
        msg: entry.msg,
        evicted: entry.evicted === true,
        human: entry.human ?? (entry.msg !== undefined ? isHumanUserMessage(entry.msg as never) : undefined),
      })
    }
  }

  /** seq → 已登记消息（供 /messages 持久化行与 WS 帧）；未登记返回 undefined */
  messageAt(seq: number): SeqMessage | undefined {
    const entry = this.messages.get(seq)
    if (!entry) return undefined
    return { seq: entry.seq, uuid: entry.uuid, msg: entry.msg }
  }

  /** uuid → seq（供 retraction/withdraw 的 uuid→seq 映射）；未登记返回 undefined */
  seqOf(uuid: string): number | undefined {
    return this.uuidToSeq.get(uuid)
  }

  /** Content blocks of every recorded row for one assistant response id,
   *  concatenated in seq order; undefined when the id is unknown.
   *
   *  Coverage, not visibility: tombstoned rows count. A retracted message's
   *  rows are tombstoned, and its disk copy must still be recognized as
   *  covered so reconcile does not resurrect it. Derived from the rows
   *  themselves rather than maintained incrementally: hydrate() can replay
   *  rows the live path already recorded, and the projection must not double
   *  them. */
  assistantMessageBlocksOf(messageId: string): readonly unknown[] | undefined {
    const seqs = this.assistantMessageSeqsOf(messageId)
    if (seqs === undefined) return undefined
    const blocks: unknown[] = []
    for (const seq of seqs) {
      const shape = assistantMessageShapeOf(this.messages.get(seq)?.msg)
      if (shape?.blocks != null) blocks.push(...shape.blocks)
    }
    return blocks
  }

  /** Whether the response still has a visible (non-tombstoned) row. A fully
   *  tombstoned response was retracted, so its disk copy must not come back
   *  even when the recorded blocks no longer match it. */
  assistantMessageHasVisibleRows(messageId: string): boolean {
    const seqs = this.assistantMessageSeqsOf(messageId)
    return seqs !== undefined && seqs.some((seq) => this.messages.get(seq)?.evicted !== true)
  }

  /** Response id → seq of its first VISIBLE row (falling back to its first
   *  recorded row when all of them are tombstoned), or undefined when the id
   *  is unknown. Used to alias a covered whole-message line's original uuid
   *  onto the covering frames (backfillFromEntries) — pointing at a visible
   *  frame keeps /messages?aroundUuid from resolving to a tombstone. */
  assistantMessageSeqOf(messageId: string): number | undefined {
    const seqs = this.assistantMessageSeqsOf(messageId)
    if (seqs === undefined) return undefined
    return seqs.find((seq) => this.messages.get(seq)?.evicted !== true) ?? seqs[0]
  }

  /** Map another uuid onto an already-recorded row, without allocating a seq.
   *  A whole-message disk line skipped as covered still has to resolve for
   *  uuid-anchored reads (/messages?aroundUuid, /history?beforeUuid); its
   *  original uuid is registered against the covering frame's seq. An existing
   *  mapping wins so a later live frame cannot re-target it. */
  registerUuidAlias(uuid: string, seq: number): void {
    if (!this.uuidToSeq.has(uuid)) this.uuidToSeq.set(uuid, seq)
  }

  private assistantMessageSeqsOf(messageId: string): readonly number[] | undefined {
    const seqs = this.assistantMessageSeqs.get(messageId)
    return seqs === undefined ? undefined : [...seqs].sort((a, b) => a - b)
  }

  private indexAssistantMessage(seq: number, msg: unknown): void {
    const id = assistantMessageShapeOf(msg)?.id
    if (id === undefined) return
    // Set, not a list: hydrating rows the live path already recorded must not
    // register the same seq twice.
    const seqs = this.assistantMessageSeqs.get(id)
    if (seqs) seqs.add(seq)
    else this.assistantMessageSeqs.set(id, new Set([seq]))
  }

  /** 驱逐 → 墓碑。返回被墓碑化的 seq 列表（未登记的 uuid 忽略）。幂等：重复 uuid 不重复返回。
   *
   *  An assistant response is recorded as one row per content block, and the
   *  CLI's retraction names whatever uuids it persisted — the original uuid of
   *  a whole-message line, or the derived per-block uuids. Resolving only the
   *  named row would leave the rest of a retracted response visible (and an
   *  aliased whole-message uuid would retract just its first block), so a uuid
   *  expands to every row of the response it belongs to. */
  evict(uuids: string[]): number[] {
    const seqsToEvict = new Set<number>()
    // One expansion per response id: a retraction names every uuid of an
    // N-block response, and re-deriving its seq set per uuid is O(N²).
    const expandedById = new Map<string, readonly number[] | undefined>()
    for (const uuid of uuids) {
      const seq = this.seqOf(uuid)
      if (seq === undefined) continue
      const id = assistantMessageShapeOf(this.messages.get(seq)?.msg)?.id
      if (id === undefined) {
        seqsToEvict.add(seq)
        continue
      }
      let responseSeqs = expandedById.get(id)
      if (responseSeqs === undefined) {
        responseSeqs = this.assistantMessageSeqsOf(id)
        expandedById.set(id, responseSeqs)
      }
      if (responseSeqs !== undefined) {
        for (const s of responseSeqs) seqsToEvict.add(s)
      } else {
        seqsToEvict.add(seq)
      }
    }
    const out: number[] = []
    for (const seq of [...seqsToEvict].sort((a, b) => a - b)) {
      const entry = this.messages.get(seq)
      if (!entry || entry.evicted) continue
      entry.evicted = true
      out.push(seq)
    }
    if (out.length > 0) this.tombsEpoch++
    return out
  }

  isEvicted(seq: number): boolean {
    return this.messages.get(seq)?.evicted === true
  }

  /**
   * 分页窗口：before 省略 = 最新一页；before 是独占上界（返回 seq < before 的
   * 最后 limit 条非墓碑消息，oldest-first）。墓碑过滤但不回收 seq。
   */
  window(before: number | undefined, limit: number): TranscriptWindow {
    const bound = before ?? this.nextSeq
    const picked: InternalEntry[] = []
    for (let seq = bound - 1; seq >= 0 && picked.length < limit; seq--) {
      const entry = this.messages.get(seq)
      if (!entry || entry.evicted) continue
      picked.push(entry)
    }
    picked.reverse()
    // limit 0 is a legal probe (a cursor-only page): the loop above picks
    // nothing, so the hasMore computation below must not dereference
    // picked[0] (it threw RangeError before the guard).
    const hasMore = limit > 0 && picked.length === limit && this.hasVisibleBelow(picked[0].seq)
    // Tombstones across the page's whole covered span — NOT just the run
    // above the newest visible seq. A tombstone can sit BELOW visible
    // messages (interrupt withdrawal races a later frame onto a higher
    // seq), and the client needs every seq in the span that will never
    // arrive. The seq space is dense (record() allocates sequentially,
    // hydrate() fills from sidecar rows), so this scan is O(span width).
    // An empty NON-probe page (limit > 0, nothing visible below the bound)
    // means EVERY seq below the bound is evicted — the walk visited them
    // all — so the span is [0, bound) and must still be declared, or a
    // hole-fill over it strands the parked frames above. A limit-0 page is
    // a cursor-only probe: no span to describe.
    const spanStart = picked.length > 0 ? picked[0].seq : limit > 0 ? 0 : bound
    const tombstones: number[] = []
    for (let seq = spanStart; seq < bound; seq++) {
      if (this.messages.get(seq)?.evicted === true) tombstones.push(seq)
    }
    return {
      generation: this.generation,
      headSeq: this.nextSeq,
      startIndex: picked.length > 0 ? picked[0].seq : bound,
      hasMore,
      messages: picked.map(({ seq, uuid, msg }) => ({ seq, uuid, msg })),
      tombstones,
    }
  }

  /** 是否仍存在比 lowestSeq 更小的非墓碑 seq（决定 hasMore）。 */
  private hasVisibleBelow(lowestSeq: number): boolean {
    for (let seq = lowestSeq - 1; seq >= 0; seq--) {
      const entry = this.messages.get(seq)
      if (entry && !entry.evicted) return true
    }
    return false
  }

  /** 是否仍存在比 seq 更大的非墓碑消息（决定 around 页的 hasNewer）。 */
  hasVisibleAfter(seq: number): boolean {
    for (let s = seq + 1; s < this.nextSeq; s++) {
      const entry = this.messages.get(s)
      if (entry && !entry.evicted) return true
    }
    return false
  }

  /** seq 正序返回水位以上的非墓碑消息（增量索引使用）。 */
  after(afterSeq: number, limit: number): SeqMessage[] {
    const out: SeqMessage[] = []
    for (let seq = afterSeq + 1; seq < this.nextSeq && out.length < limit; seq++) {
      const entry = this.messages.get(seq)
      if (!entry || entry.evicted) continue
      out.push({ seq: entry.seq, uuid: entry.uuid, msg: entry.msg })
    }
    return out
  }

  /** 以 seq 为中心的一页。目标不存在或已墓碑时返回 null。 */
  around(seq: number, beforeCount: number, afterCount: number): (TranscriptWindow & { hasNewer: boolean }) | null {
    const target = this.messages.get(seq)
    if (!target || target.evicted) return null

    const before: InternalEntry[] = []
    for (let s = seq - 1; s >= 0 && before.length < beforeCount; s--) {
      const entry = this.messages.get(s)
      if (!entry || entry.evicted) continue
      before.push(entry)
    }
    before.reverse()

    const after: InternalEntry[] = []
    for (let s = seq + 1; s < this.nextSeq && after.length < afterCount; s++) {
      const entry = this.messages.get(s)
      if (!entry || entry.evicted) continue
      after.push(entry)
    }

    const picked = [...before, target, ...after]
    const startIndex = picked[0].seq
    const endSeq = picked[picked.length - 1].seq
    const tombstones: number[] = []
    for (let s = startIndex; s <= endSeq; s++) {
      const entry = this.messages.get(s)
      if (!entry || entry.evicted) tombstones.push(s)
    }
    return {
      generation: this.generation,
      headSeq: this.nextSeq,
      startIndex,
      hasMore: this.hasVisibleBelow(startIndex),
      hasNewer: this.hasVisibleAfter(endSeq),
      messages: picked.map(({ seq: s, uuid, msg }) => ({ seq: s, uuid, msg })),
      tombstones,
    }
  }

  /** 跨 store 实例续上世代（in-place compact）：同一个 session id 换了一个
   *  全新的 store（seq 从 0 重新分配），但 generation 必须继续增长——客户端
   *  把 generation 变化视为「旧宇宙已死」并重新锚定，而 `session-cleared`
   *  处理器把 stale floor 置为 `oldGeneration + 1`；若新 store 从 0 开始，
   *  `/messages` 与 live 帧永远低于这个 floor，所有已连接标签页都会卡在
   *  transcript 加载失败。 */
  continueGeneration(previous: number): void {
    this.generation = previous + 1
  }

  /** 世代切换（native in-place compact）：generation+1，seq 归零，清空索引。
   *  注意（frame-bridge.ts messageFrameJson 的 frame-cache 不变量）：
   *  reset() 之后若该 session 仍在向已连接客户端广播旧消息对象，必须让
   *  messageFrameJsonCache 失效——否则缓存的 live 帧会带旧 generation。
   *  当前唯一调用方 runAutoCompact 在 reset() 同时清空 ring（s.history=[]），
   *  旧对象不再广播，新 compact 帧是全新对象，故不变量自然满足。 */
  reset(): void {
    this.generation++
    this.nextSeq = 0
    this.messages.clear()
    this.uuidToSeq.clear()
    this.assistantMessageSeqs.clear()
  }

  /** 对账：从持久化行恢复内存索引（Task 3 负责加载行；本方法只做纯内存恢复）。 */
  hydrate(rows: HydrateRow[]): void {
    let evictedCount = 0
    for (const row of rows) {
      this.nextSeq = Math.max(this.nextSeq, row.seq + 1)
      this.messages.set(row.seq, {
        seq: row.seq,
        uuid: row.uuid,
        msg: row.msg,
        evicted: row.evicted === true ? true : undefined,
        human: row.human === true ? true : undefined,
      })
      if (row.evicted === true) evictedCount++
      if (row.uuid !== null) this.uuidToSeq.set(row.uuid, row.aliasToSeq ?? row.seq)
      this.indexAssistantMessage(row.seq, row.msg)
    }
    // Restore the durable tombstoneEpoch from committed tombstone rows so it
    // survives rehydrate monotonically (spec §8.3: holder reload 不把 epoch 归零).
    // Tombstones are append-only, so the row count never decreases; max() keeps
    // it monotonic if hydrate runs over an already-evolved store.
    this.tombsEpoch = Math.max(this.tombsEpoch, evictedCount)
  }
}
