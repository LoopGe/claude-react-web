// SessionDeletionRegistry: pure deletion state machine extracted from
// SessionManager. Owns tombstones, active delete attempt counts, permanent
// clear replacement tracking and the title-write barrier; no I/O and no
// session-manager dependency.

export class SessionDeletionRegistry {
  /** Active deletion attempt gate (also acts as the tombstone while a delete
   *  is in flight). */
  private activeDeletes = new Set<string>()
  /** Completed ordinary deletes stay tombstoned until explicit adoption. */
  private ordinaryDeleted = new Set<string>()
  /** Counts concurrent delete attempts per id; a failed attempt only clears
   *  the active gate when no sibling attempt remains. */
  private deleteAttemptCounts = new Map<string, number>()
  /** Completed permanent deletes stay tombstoned permanently. */
  private completedPermanent = new Set<string>()
  /** Failed permanent clears retain their already-created replacement so a
   *  repeated command retries deletion instead of accumulating empty sessions. */
  private permanentClearReplacements = new Map<string, string>()
  /** Serialized transcript-title writes drained before permanent deletion. */
  private pendingTitleWrites = new Map<string, Promise<void>>()

  isTombstoned(id: string): boolean {
    return this.activeDeletes.has(id)
      || this.ordinaryDeleted.has(id)
      || this.completedPermanent.has(id)
  }

  isPermanentlyDeleted(id: string): boolean {
    return this.completedPermanent.has(id)
  }

  hasActiveDeletion(id: string): boolean {
    return this.deleteAttemptCounts.has(id)
  }

  isOrdinaryTombstoned(id: string): boolean {
    return this.ordinaryDeleted.has(id)
  }

  beginDeletion(id: string): void {
    this.activeDeletes.add(id)
    this.deleteAttemptCounts.set(id, (this.deleteAttemptCounts.get(id) ?? 0) + 1)
  }

  failDeletion(id: string, allowResume: boolean): void {
    if (this.completedPermanent.has(id)) {
      this.deleteAttemptCounts.delete(id)
      return
    }
    const remaining = (this.deleteAttemptCounts.get(id) ?? 1) - 1
    if (remaining > 0) {
      this.deleteAttemptCounts.set(id, remaining)
      return
    }
    this.deleteAttemptCounts.delete(id)
    if (allowResume) this.activeDeletes.delete(id)
  }

  finishPermanentDeletion(id: string): void {
    this.deleteAttemptCounts.delete(id)
    this.activeDeletes.delete(id)
    this.ordinaryDeleted.delete(id)
    this.completedPermanent.add(id)
  }

  finishOrdinaryDeletion(id: string): void {
    // A completed ordinary delete now owns the tombstone until explicit
    // adoption.
    this.failDeletion(id, false)
    if (this.completedPermanent.has(id)) {
      this.activeDeletes.delete(id)
      this.ordinaryDeleted.delete(id)
      return
    }
    this.ordinaryDeleted.add(id)
    if (!this.deleteAttemptCounts.has(id)) this.activeDeletes.delete(id)
  }

  /** Explicit resume(..., { allowAdopt: true }) clears an ordinary delete's
   *  tombstone. Active or completed permanent deletion remains blocked. */
  allowExplicitAdoption(id: string): void {
    if (!this.completedPermanent.has(id) && !this.deleteAttemptCounts.has(id)) {
      this.activeDeletes.delete(id)
      this.ordinaryDeleted.delete(id)
    }
  }

  /** Remove the ordinary tombstone during a failed permanent-delete rollback
   *  once no active delete attempt remains. */
  clearOrdinaryTombstone(id: string): void {
    this.ordinaryDeleted.delete(id)
  }

  replacementForPermanentClear(id: string): string | undefined {
    return this.permanentClearReplacements.get(id)
  }

  setPermanentClearReplacement(id: string, replacementId: string): void {
    this.permanentClearReplacements.set(id, replacementId)
  }

  clearPermanentClearReplacement(id: string): void {
    this.permanentClearReplacements.delete(id)
  }

  /** Serialize transcript-title writes so permanent deletion can drain them
   *  before unlinking the main JSONL. */
  trackTitleWrite(id: string, write: () => Promise<void>): void {
    if (this.isTombstoned(id)) return
    const guardedWrite = () => this.isTombstoned(id) ? Promise.resolve() : write()
    const previous = this.pendingTitleWrites.get(id)
    const next = previous ? previous.then(guardedWrite) : guardedWrite()
    this.pendingTitleWrites.set(id, next)
    void next.finally(() => {
      if (this.pendingTitleWrites.get(id) === next) this.pendingTitleWrites.delete(id)
    })
  }

  /** Current pending title-write chain for one id (already resolved when none). */
  waitForTitleWrites(id: string): Promise<void> {
    return this.pendingTitleWrites.get(id) ?? Promise.resolve()
  }
}
