// server/providers/native/read-state.ts
import {
  NativeFileChangedError,
  nativeMtimeFloor,
  resolveNativeReadTarget,
  sameNativeFileIdentity,
  type NativeReadObservation,
  type NativeReadTarget,
  type NativeTextWindow,
} from './file-read.js'

const READ_STATE_CAPACITY = 256

interface ModelCandidate {
  observation: NativeReadObservation
  nextLine: number
  endByteOffset: number
}

interface ReadStateEntry {
  pendingHost?: NativeReadObservation
  /** The last observed current version — ANY successful read observation
   *  (a partial model window included) authorizes Edit, DSH-style; freshness
   *  is re-checked against this identity at edit time. */
  observed?: NativeReadObservation
  /** A COMPLETE read (whole file to EOF) handed to the MODEL. Only this proof
   *  may answer a repeat Read; partial reads and host previews never qualify. */
  modelComplete?: NativeReadObservation
  candidate?: ModelCandidate
}

/** In-memory record of the file versions this session observed through reads.
 * Entries share one bounded LRU; none is durable. */
export class NativeReadState {
  private readonly entries = new Map<string, ReadStateEntry>()

  private entry(target: NativeReadTarget, create = false): ReadStateEntry | undefined {
    const key = target.realPath
    let entry = this.entries.get(key)
    if (!entry && create) entry = {}
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size > READ_STATE_CAPACITY) {
      const oldest = this.entries.keys().next().value as string
      this.entries.delete(oldest)
    }
    return entry
  }

  private invalidateChangedIdentity(entry: ReadStateEntry, observation: NativeReadObservation): void {
    if (entry.observed && !sameNativeFileIdentity(entry.observed.identity, observation.identity)) {
      delete entry.observed
    }
    if (entry.modelComplete && !sameNativeFileIdentity(entry.modelComplete.identity, observation.identity)) {
      delete entry.modelComplete
    }
    if (entry.candidate && !sameNativeFileIdentity(entry.candidate.observation.identity, observation.identity)) {
      delete entry.candidate
    }
  }

  observeHost(observation: NativeReadObservation): void {
    const entry = this.entry(observation.target, true)!
    this.invalidateChangedIdentity(entry, observation)
    entry.pendingHost = observation
  }

  /** A model read that verified the whole file's bytes without producing a
   *  line-window observation (the notebook render path). Authorizes Edit like
   *  any read; never answers a repeat Read. */
  observeModelRead(target: NativeReadTarget): void {
    const entry = this.entry(target, true)!
    entry.observed = { target, identity: target.identity }
    delete entry.candidate
  }

  async seedReadState(cwd: string, path: string, mtimeMs: number, extraRoots?: readonly string[]): Promise<void> {
    let target: NativeReadTarget
    try {
      target = await resolveNativeReadTarget(cwd, path, extraRoots)
    } catch {
      return
    }
    const entry = this.entries.get(target.realPath)
    const observation = entry?.pendingHost
    if (!entry || !observation) return
    if (!sameNativeFileIdentity(observation.identity, target.identity)
      || !sameNativeFileIdentity(observation.target.identity, observation.identity)) {
      this.entries.delete(target.realPath)
      return
    }
    if (nativeMtimeFloor(observation.identity) !== mtimeMs) return
    // Refreshes only the Edit observation; modelComplete (the repeat-Read
    // proof) is deliberately left untouched.
    entry.observed = observation
    delete entry.pendingHost
    delete entry.candidate
    this.entry(target)
  }

  /** True when this session already returned the whole current file to the
   *  MODEL and the bytes on disk are still exactly those bytes. Read-only
   *  question: it never consumes or changes the proof Edit relies on; partial
   *  reads and host-seeded reads (the UI's file preview) never count — the
   *  model has not seen the whole file. */
  unchangedSinceRead(target: NativeReadTarget): boolean {
    const entry = this.entries.get(target.realPath)
    if (!entry?.modelComplete) return false
    if (!sameNativeFileIdentity(entry.modelComplete.identity, target.identity)) return false
    this.entry(target)
    return true
  }

  continuation(target: NativeReadTarget, startLine: number): { byteOffset: number } | undefined {
    const entry = this.entries.get(target.realPath)
    const candidate = entry?.candidate
    if (!entry || !candidate) return undefined
    if (!sameNativeFileIdentity(candidate.observation.identity, target.identity)) {
      delete entry.candidate
      if (entry.observed && !sameNativeFileIdentity(entry.observed.identity, target.identity)) delete entry.observed
      if (entry.modelComplete && !sameNativeFileIdentity(entry.modelComplete.identity, target.identity)) delete entry.modelComplete
      return undefined
    }
    if (candidate.nextLine !== startLine) return undefined
    this.entry(target)
    return { byteOffset: candidate.endByteOffset }
  }

  recordModelWindow(window: NativeTextWindow, continued: boolean): void {
    const observation = window.observation
    const entry = this.entry(observation.target, true)!
    this.invalidateChangedIdentity(entry, observation)
    // The complete-read bookkeeping below serves only the repeat-Read dedupe
    // and the continuation fast path, not Edit.
    entry.observed = observation

    if (continued) {
      const candidate = entry.candidate
      if (!candidate
        || candidate.nextLine !== window.startLine
        || !sameNativeFileIdentity(candidate.observation.identity, observation.identity)) {
        return
      }
    } else if (window.startLine !== 1) {
      return
    }

    if (window.reachedEof) {
      delete entry.candidate
      if (window.startLine === 1 || continued) {
        entry.modelComplete = observation
        delete entry.pendingHost
      }
      return
    }

    entry.candidate = {
      observation,
      nextLine: window.endLine + 1,
      endByteOffset: window.endByteOffset,
    }
  }

  async assertEditable(
    cwd: string,
    path: string,
    extraRoots?: readonly string[],
    options?: { allowOutsideRoots?: boolean },
  ): Promise<NativeReadTarget> {
    const target = await resolveNativeReadTarget(cwd, path, extraRoots, options)
    const entry = this.entries.get(target.realPath)
    if (!entry?.observed) {
      throw new NativeFileChangedError(`file must be read before editing: ${path}`)
    }
    if (!sameNativeFileIdentity(entry.observed.identity, target.identity)) {
      this.entries.delete(target.realPath)
      throw new NativeFileChangedError(`file changed since its last read: ${path}`)
    }
    this.entry(target)
    return target
  }

  completeEdit(observation: NativeReadObservation): void {
    const target = { ...observation.target, identity: observation.identity }
    const entry = this.entry(target, true)!
    const verified = { target, identity: observation.identity }
    entry.observed = verified
    entry.modelComplete = verified
    delete entry.pendingHost
    delete entry.candidate
  }

  /** The resolved paths this session has tracked reads for (host or model).
   *  Recall exclusion consumes this: a memory file already read this session is
   *  never re-injected (spec §7.1, CLI `lZe` precedent). A snapshot copy — the
   *  caller must not mutate the LRU through it.
   *
   *  Each entry contributes BOTH its realpath key and the lexical absolute path
   *  the read requested, each run through `memoryReadPathKey` (win32 case-fold):
   *  recall candidates carry lexical paths under the (possibly symlinked or
   *  case-variant) memory root, so matching only the realpath key would re-inject
   *  a file the model already read through a different alias of the same root. */
  readPaths(): ReadonlySet<string> {
    const out = new Set<string>()
    for (const [realPath, entry] of this.entries) {
      out.add(memoryReadPathKey(realPath))
      const observation = entry.observed ?? entry.pendingHost ?? entry.candidate?.observation
      if (observation) out.add(memoryReadPathKey(observation.target.absolutePath))
    }
    return out
  }

  clear(): void {
    this.entries.clear()
  }
}

/** Canonical membership key for recall's read-state exclusion: win32 paths are
 *  case-insensitive, so a case-variant alias of an already-read memory file must
 *  still exclude it. Shared by `readPaths` (the set's keys) and `excludeCandidates`
 *  (the candidate lookup) so both sides normalize identically. */
export function memoryReadPathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}
