//
// Tail window of ONE background shell / monitor run (native provider).
//
// Phase 1 streamed the run's newest 128 KiB over the WS `task-output` channel
// and that was the whole view. Phase 2 keeps the same live channel and adds a
// second source: the run's durable spool on disk, which the pane reads
// backwards in byte-window pages (`GET …/tasks/:taskId/output`).
//
// This hook is the client's window, not a session-store registry entry: it is
// keyed by (session, task), exists only while the Tasks panel has the row
// expanded, and holds at most a `<pre>` worth of text.
//
// Chunks, never one string: an `at` gap (a coalesced burst, a writer drop, a
// pruned head, a reconnect) must stay visible as a marker, and a page
// prepended from the spool must not be rewritten by later increments.
// Rendering folds the chunks once, in `renderTaskOutput`.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../i18n/useT'
import { api } from './useApi'
import { useWsHub } from './useWsHub'
import type { WsError, WsTaskOutput } from '../ws-types'
import type { TaskResultPage, TaskResultUnavailable } from '../../shared/tasks'
import type { TaskOutputStreamUnavailableReason } from '../../shared/task-output'
import {
  renderTaskOutputChunks,
  type TaskOutputChunk,
  type TaskOutputPage,
  type TaskOutputRead,
} from '../../shared/task-output'

/** Characters the pane keeps rendered. A `<pre>` of 1 MiB is already the
 *  practical ceiling for one DOM node; live increments past it drop the head,
 *  and a requested page that would cross it is refused outright (so a user
 *  paging through history is never silently truncated mid-page). */
export const OUTPUT_RENDER_CAP_CHARS = 1024 * 1024

export interface TaskOutputState {
  /** Ascending, deduped by `at` coverage (a chunk starting inside bytes the
   *  window already holds is skipped, never duplicated). */
  chunks: TaskOutputChunk[]
  /** `at` of `chunks[0]`; the cursor for `loadEarlier` (`0` = the window
   *  already reaches the run's first byte). */
  headAt: number
  /** Next unassigned `at` as the server last reported it. */
  total: number
  /** False once the run's final item arrived. The text stays on screen. */
  live: boolean
  /** Server bytes below the retained boundary are gone. */
  pruned: boolean
  /** Live increments forced a head drop at the render cap. */
  truncatedHead: boolean
  /** A requested page was refused at the render cap. */
  capReached: boolean
  loadingEarlier: boolean
  /** The last page came back empty: the pane reached the spool's start. */
  exhausted: boolean
  /** A fetch / channel failure, or a spool write error reported by the page. */
  error: string | null
  /** The live channel refused this run (or died). Text already on screen from
   *  the live tail stays; fallback text is labelled by `source`. */
  channelDown: boolean
  /** Machine cause of the refusal; the pane maps it to a localized note. */
  channelReason: TaskOutputStreamUnavailableReason | null
  /** Where the on-screen text came from. */
  source: 'live' | 'spool' | 'result' | 'none'
  /** The capped model-facing result when neither the channel nor the spool
   *  could serve the run. */
  resultText: string | null
}

const EMPTY: TaskOutputState = {
  chunks: [],
  headAt: 0,
  total: 0,
  live: true,
  pruned: false,
  truncatedHead: false,
  capReached: false,
  loadingEarlier: false,
  exhausted: false,
  error: null,
  channelDown: false,
  channelReason: null,
  source: 'live',
  resultText: null,
}

function charsOf(chunks: readonly TaskOutputChunk[]): number {
  let total = 0
  for (const chunk of chunks) total += chunk.text.length
  return total
}

function coveredEnd(chunks: readonly TaskOutputChunk[]): number {
  const last = chunks[chunks.length - 1]
  return last ? last.at + last.bytes : 0
}

/** Append the chunks that start at or after the window's covered end. A
 *  straddling chunk is skipped rather than clipped: its overlap would
 *  duplicate text, and the spool's and the ring's chunk boundaries differ at
 *  a seam. */
function appendCovered(
  chunks: readonly TaskOutputChunk[],
  incoming: readonly TaskOutputChunk[],
  from: number,
): TaskOutputChunk[] {
  let end = from
  let out: TaskOutputChunk[] | null = null
  for (const chunk of incoming) {
    if (chunk.at < end) continue
    if (!out) out = chunks.slice()
    out.push(chunk)
    end = chunk.at + chunk.bytes
  }
  return out ?? (chunks as TaskOutputChunk[])
}

/** Drop the oldest chunks until the rendered text fits the cap (always keeps
 *  the newest chunk, like the ring's own head drop). */
function capHead(chunks: TaskOutputChunk[]): { chunks: TaskOutputChunk[]; truncated: boolean } {
  let total = charsOf(chunks)
  if (total <= OUTPUT_RENDER_CAP_CHARS) return { chunks, truncated: false }
  let start = 0
  while (start < chunks.length - 1 && total > OUTPUT_RENDER_CAP_CHARS) {
    total -= chunks[start].text.length
    start++
  }
  return { chunks: chunks.slice(start), truncated: start > 0 }
}

/** Fold one `task-output` item into the window. Pure so the wire contract
 *  (a reset keeps spool-paged history below `earliest` and replaces the live
 *  segment, otherwise append with coverage dedupe, bounded length) is testable
 *  without a socket. */
export function applyTaskOutputFrame(
  prev: TaskOutputState,
  delta: Pick<WsTaskOutput, 'reset' | 'earliest' | 'total' | 'chunks' | 'lossy' | 'closed'>,
): TaskOutputState {
  // A reset is a FULL snapshot of the ring: history paged from the spool below
  // its `earliest` survives a reconnect, everything the ring still holds is
  // replaced by the snapshot itself.
  const base = delta.reset ? prev.chunks.filter((chunk) => chunk.at < delta.earliest) : prev.chunks
  const appended = appendCovered(base, delta.chunks, coveredEnd(base))
  const capped = capHead(appended)
  return {
    ...prev,
    chunks: capped.chunks,
    headAt: capped.chunks[0]?.at ?? (delta.reset ? delta.earliest : prev.headAt),
    total: Math.max(prev.total, delta.total),
    live: delta.closed ? false : prev.live,
    pruned: prev.pruned || (delta.reset && delta.earliest > 0),
    truncatedHead: prev.truncatedHead || capped.truncated,
    error: null,
    // A frame is the channel speaking again: whatever refusal or fallback the
    // pane held is superseded by the live truth.
    channelDown: false,
    channelReason: null,
    source: 'live',
    resultText: null,
  }
}

/** Fold one page of the run's spool in front of the window. A page is only
 *  accepted whole: prepending part of it would leave a hole the reader cannot
 *  see the end of, and `capReached` is what tells the user why. */
export function applyTaskOutputPage(prev: TaskOutputState, page: TaskOutputPage): TaskOutputState {
  const base: TaskOutputState = {
    ...prev,
    loadingEarlier: false,
    pruned: prev.pruned || page.pruned,
    total: Math.max(prev.total, page.total),
    error: page.error ?? prev.error,
  }
  // Older than the window's head. A chunk straddling `headAt` (possible when
  // the ring's and the spool's chunk boundaries differ) is skipped, not
  // clipped: the overlap would duplicate text.
  const older = page.chunks.filter((chunk) => chunk.at < prev.headAt && chunk.at + chunk.bytes <= prev.headAt)
  if (older.length === 0) return { ...base, exhausted: true }
  if (charsOf(older) + charsOf(prev.chunks) > OUTPUT_RENDER_CAP_CHARS) {
    return { ...base, capReached: true }
  }
  return {
    ...base,
    chunks: [...older, ...prev.chunks],
    headAt: older[0].at,
    exhausted: false,
    capReached: false,
  }
}

/** Seed the pane from the newest spool page after the live channel refused
 *  the run (restart, dormant session, …). The page is the saved truth, so it
 *  replaces the window whole; `exhausted` is decided by whether its head
 *  already reaches the retained start. */
export function applySpoolFallback(
  prev: TaskOutputState,
  page: TaskOutputPage,
  reason: TaskOutputStreamUnavailableReason,
): TaskOutputState {
  const headAt = page.chunks[0]?.at ?? page.pageStart
  return {
    ...prev,
    chunks: page.chunks,
    headAt,
    total: page.total,
    live: false,
    pruned: page.pruned,
    truncatedHead: false,
    capReached: false,
    loadingEarlier: false,
    exhausted: headAt <= page.earliest,
    error: null,
    channelDown: true,
    channelReason: reason,
    source: 'spool',
    resultText: null,
  }
}

/** Show the capped model-facing result — the last surviving body — when
 *  neither the live channel nor a spool page could serve the run. */
export function applyResultFallback(
  prev: TaskOutputState,
  result: string,
  reason: TaskOutputStreamUnavailableReason,
): TaskOutputState {
  // A channel that died mid-stream leaves real text on screen; the capped
  // result is not an upgrade over it.
  if (prev.chunks.length > 0) return applyChannelUnavailable(prev, reason)
  return {
    ...prev,
    live: false,
    error: null,
    channelDown: true,
    channelReason: reason,
    source: 'result',
    resultText: result,
  }
}

/** No live channel. Keep any text the pane already holds; the pane shows the
 *  reason note only when there is nothing else to show. */
export function applyChannelUnavailable(
  prev: TaskOutputState,
  reason: TaskOutputStreamUnavailableReason,
): TaskOutputState {
  return {
    ...prev,
    live: false,
    channelDown: true,
    channelReason: reason,
    source: prev.chunks.length > 0 || prev.resultText !== null ? prev.source : 'none',
  }
}

/** The `<pre>` body. The fold itself lives in `shared/task-output.ts` so a
 *  model-facing page marks a hole exactly as this pane does; this is the
 *  pane's name for it. */
export function renderTaskOutput(chunks: readonly TaskOutputChunk[]): string {
  return renderTaskOutputChunks(chunks)
}

export function useTaskOutputStore(
  sessionId: string,
  taskId: string,
  enabled = true,
): { state: TaskOutputState; loadEarlier: () => void } {
  const hub = useWsHub()
  const tRuntime = useT('runtime')
  const [state, setState] = useState<TaskOutputState>(EMPTY)
  // `loadEarlier` reads the current window without re-creating its callback on
  // every frame (the button is clicked, not streamed).
  const stateRef = useRef(state)
  // Written in an effect, not during render: a ref assigned mid-render is the
  // `react-hooks/refs` anti-pattern. Effects run after commit, so a click can
  // only ever read a state this window has already painted.
  useEffect(() => { stateRef.current = state }, [state])

  useEffect(() => {
    if (!enabled) return
    // No manual reset: the server's first item is always a `reset` snapshot,
    // which replaces whatever this state held.
    let disposed = false
    let fallbackStarted = false
    // A refused channel is not the end of the run's text: the durable spool
    // survives a restart, and the task-results sidecar keeps the capped
    // model-facing result. Walk that fallback chain once per mount.
    const fetchFallback = async (reason: TaskOutputStreamUnavailableReason) => {
      if (fallbackStarted) return
      fallbackStarted = true
      let page: TaskOutputRead | null = null
      try {
        page = await api.get<TaskOutputRead>(
          `/sessions/${sessionId}/tasks/${encodeURIComponent(taskId)}/output`,
        )
      } catch { /* fall through to the capped result */ }
      if (disposed) return
      if (page?.available) {
        const spoolPage = page
        setState((prev) => applySpoolFallback(prev, spoolPage, reason))
        return
      }
      let result: TaskResultPage | TaskResultUnavailable | null = null
      try {
        result = await api.get<TaskResultPage | TaskResultUnavailable>(
          `/sessions/${sessionId}/tasks/${encodeURIComponent(taskId)}/result?offset=0`,
        )
      } catch { /* nothing else to read */ }
      if (disposed) return
      if (result?.available) {
        const body = result.result
        setState((prev) => applyResultFallback(prev, body, reason))
        return
      }
      setState((prev) => applyChannelUnavailable(prev, reason))
    }
    const removeListener = hub.addSessionListener(sessionId, (frame) => {
      if (disposed) return
      if (frame.kind === 'error') {
        const err = frame as WsError
        // Errors are session-scoped and several channels share the frame
        // kind; only this task's refusal concerns this pane.
        if (err.taskId !== taskId) return
        const reason = err.reason ?? 'task-not-live'
        setState((prev) => applyChannelUnavailable(prev, reason))
        void fetchFallback(reason)
        return
      }
      if (frame.kind !== 'task-output') return
      const f = frame as WsTaskOutput
      if (f.taskId !== taskId) return
      setState((prev) => applyTaskOutputFrame(prev, f))
    })
    const releaseChannel = hub.subscribeTaskOutput(sessionId, taskId)
    return () => {
      disposed = true
      removeListener()
      releaseChannel()
    }
  }, [hub, sessionId, taskId, enabled, tRuntime])

  const loadEarlier = useCallback(() => {
    const current = stateRef.current
    if (!enabled || current.loadingEarlier || current.exhausted || current.capReached) return
    // Nothing to page from yet: the window is empty and already at byte 0.
    if (current.headAt <= 0 && current.chunks.length === 0) return
    setState((prev) => ({ ...prev, loadingEarlier: true }))
    api
      .get<TaskOutputRead>(`/sessions/${sessionId}/tasks/${taskId}/output?before=${current.headAt}`)
      .then((page) => {
        setState((prev) => (page.available
          ? applyTaskOutputPage(prev, page)
          // No spool at all (a foreground command, or an evicted run): nothing
          // further to read, and the live tail is what the pane has.
          : { ...prev, loadingEarlier: false, exhausted: true }))
      })
      .catch((err: unknown) => {
        setState((prev) => ({
          ...prev,
          loadingEarlier: false,
          error: err instanceof Error ? err.message : tRuntime('task.loadEarlierFailed'),
        }))
      })
  }, [sessionId, taskId, enabled, tRuntime])

  return { state, loadEarlier }
}
