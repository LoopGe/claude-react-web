# Mention File Cards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Under every sent user message that contains `@path` mentions, render a row of compact two-line file cards whose state (dir / Folder / Not found) is probed live from disk.

**Architecture:** Double display — the inline prose chips are untouched; a new `MentionCardRow` sits below the message body. A new `POST /sessions/:id/mention-stat` endpoint stats path batches against `meta.cwd` (pure fs, dormant-safe, same resolver shape as `file-search`). A session-level `useMentionStat` provider coalesces unknown-path requests (50 ms debounce), caches results in a Map, and invalidates on `git-snapshot` frames — the exact moment a mutating tool changed the filesystem.

**Tech Stack:** Hono route (`server/routes/sessions.ts`), React 19 context + hook, vitest (node for server, happy-dom for client), Playwright E2E under `playwright.app.config.ts`, chat.css theme tokens.

**Spec:** `docs/superpowers/specs/2026-11-30-mention-file-cards-design.md` (commit 33b1eeaa)

## Global Constraints

- The inline `UserMentionChip`, `UserProseRun`, `splitUserContentSegments`, composer, and every search ordinal path (`countMatches` on the serialized `@path` text) stay UNCHANGED. Card-row text never enters the search text space or the select-to-quote projection (`data-text-interaction-exclude`).
- CSS: no hardcoded hex — theme variables only, reusing existing `--accent/--ok/--warn/--danger(-text)`, `--fg-muted`, `--bg-elev`, `--border`, `--btn-hover-bg` via `color-mix(in srgb, … , transparent)` compositions; radius only through `--radius-*` tokens (card tier `md`, tile `sm` — roles registered in `radius-roles.test.ts`).
- Server: no live `Query` needed (use `sm.get(id)` — 404 for unknown sessions, dormant answers); validation rejects absolute paths, `..` segments, empty strings and >200-path batches with 400; diagnostics through the module's existing `createLogger` scope, never bare `console.*`.
- Hook fetches go through `useApi()` (`src/hooks/useApi.ts`, `post<T>(path, body)`); no new API client.
- TDD: every step that adds behavior writes the failing test first, runs it, sees it fail for the right reason, then implements.
- Commits: conventional commits, lowercase verb subject (commitlint gates `subject-case` and `footer-leading-blank`); attribution footer `Co-Authored-By: Claude Code <noreply@anthropic.com>` after one blank line.
- Never commit unreviewed code: after the last task, run `code-review` on the full diff before the final commit lands.

## Review Focus

Failure modes most likely to bite, each pinned by the owning task:

1. **Request storm from re-renders** — a card row that calls `request()` on every render (new array identity) would hammer the endpoint. Prevented by a joined-paths cache key + idempotent queueing + debounce. → Task 2 tests.
2. **Dormant sessions** — the endpoint must NOT route through the live-Query path; `file-search` (`sm.get`) is the precedent. → Task 1 test with a `get` that throws if a live Query were required.
3. **`git-snapshot` fanout semantics** — the frame arrives on every session of the repo group; the hook must invalidate by clearing the map, not by assuming a per-file delta. → Task 2 test.
4. **Quote opacity** — an `@token` inside a blockquote is literal text in a `quote` segment and must yield no card. → Task 4 regression pin.
5. **Missing files stay clickable** — `Not found` cards deliberately still dispatch `openMentionResource` (read-failed frame is the answer). → Task 3 test.

---

### Task 1: Server `POST /sessions/:id/mention-stat`

**Files:**
- Modify: `server/routes/sessions.ts` (add the route next to `read-file`/`file-search`, ~line 1335)
- Test: `server/routes/sessions-mention-stat.test.ts` (create)

**Interfaces:**
- Consumes: `buildSessionRouter(sm)` (existing export, sessions.ts:316); `sm.get(id) -> { cwd?: string, ... }` (404 via HttpError for unknown ids — same as file-search).
- Produces: `POST /sessions/:id/mention-stat` — request `{ paths: string[] }`, response `{ stats: Array<{ path: string; exists: boolean; isDir: boolean }> }`; each input path echoed once, order preserved. Errors: 404 unknown session; 400 body not an object / `paths` not an array / any path absolute, `..`-containing, or empty / more than 200 paths.

- [ ] **Step 1: Write the failing route tests**

Create `server/routes/sessions-mention-stat.test.ts` following the `sessions-read-file.test.ts` harness (a minimal `sm` stub + `buildSessionRouter`, `app.request`):

```ts
import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

async function makeRepo() {
  const cwd = await mkdtemp(join(tmpdir(), 'mention-stat-'))
  await writeFile(join(cwd, 'a.md'), 'x')
  await mkdir(join(cwd, 'docs'))
  return cwd
}

function appFor(cwd: string | undefined) {
  const sm = {
    get: vi.fn((id: string) => {
      if (id !== 's1') throw new Error('unknown session')
      return { cwd }
    }),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

async function post(app: ReturnType<typeof appFor>['app'], body: unknown) {
  return app.request('/sessions/s1/mention-stat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
```

Cases to write (all in this file):

```ts
it('stats relative paths against meta.cwd', async () => {
  const cwd = await makeRepo()
  const { app } = appFor(cwd)
  const res = await post(app, { paths: ['a.md', 'docs', 'missing.txt'] })
  expect(res.status).toBe(200)
  expect((await res.json()).stats).toEqual([
    { path: 'a.md', exists: true, isDir: false },
    { path: 'docs', exists: true, isDir: true },
    { path: 'missing.txt', exists: false, isDir: false },
  ])
  await rm(cwd, { recursive: true, force: true })
})

it('answers a dormant session (no live Query) — sm.get is enough', async () => {
  const cwd = await makeRepo()
  const { app, sm } = appFor(cwd)
  await post(app, { paths: ['a.md'] })
  expect(sm.get).toHaveBeenCalledWith('s1')
  await rm(cwd, { recursive: true, force: true })
})

it('404s an unknown session', async () => {
  const { app } = appFor('/tmp')
  const res = await app.request('/sessions/s2/mention-stat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paths: ['a.md'] }),
  })
  expect(res.status).toBe(404)
})

it('400s absolute paths, .. segments, empty strings, non-string entries, and >200 paths', async () => {
  const { app } = appFor('/tmp')
  for (const bad of [['/etc/passwd'], ['../x'], [''], [123], Array.from({ length: 201 }, (_, i) => `f${i}.ts`)]) {
    const res = await post(app, { paths: bad })
    expect(res.status).toBe(400)
  }
})

it('400s a malformed body', async () => {
  const { app } = appFor('/tmp')
  expect((await post(app, { nope: 1 })).status).toBe(400)
  expect((await post(app, 'strings')).status).toBe(400)
})

it('empty paths returns empty stats', async () => {
  const { app } = appFor('/tmp')
  const res = await post(app, { paths: [] })
  expect(res.status).toBe(200)
  expect((await res.json()).stats).toEqual([])
})

it('reports a dangling symlink as missing', async () => {
  const cwd = await makeRepo()
  await symlink(join(cwd, 'nowhere'), join(cwd, 'link'))
  const { app } = appFor(cwd)
  const res = await post(app, { paths: ['link'] })
  expect((await res.json()).stats[0]).toEqual({ path: 'link', exists: false, isDir: false })
  await rm(cwd, { recursive: true, force: true })
})
```

(Import `symlink` from `node:fs/promises` for the last case; the `404` case mirrors the read-file test's unknown-session pattern — construct with `get` throwing for the requested id and expect 404, matching how file-search tests assert it.)

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run server/routes/sessions-mention-stat.test.ts`
Expected: FAIL — every POST returns 404 (no route).

- [ ] **Step 3: Implement the route**

In `server/routes/sessions.ts`, immediately after the `file-search` route (~line 1345), add — using the file's existing `log` and `HttpError` conventions:

```ts
  // Existence probe for @mention file cards. Resolves each (grammar-normalized
  // relative) path against the session cwd from meta — pure fs, NO live Query,
  // dormant sessions answer (same resolver shape as file-search). The mention
  // grammar forbids absolute / .. paths client-side; this is the server-side
  // re-check (defense in depth). ENOENT/ENOTDIR — and any other stat error —
  // report missing; a local EACCES is an operator condition, not a UI state.
  app.post('/sessions/:id/mention-stat', async (c) => {
    const info = sm.get(c.req.param('id')) // 404 for unknown sessions
    if (!info?.cwd) throw new HttpError(400, 'session has no cwd — cannot stat mentions')
    const body = await c.req.json().catch(() => null)
    const paths = (body as { paths?: unknown } | null)?.paths
    if (!Array.isArray(paths) || paths.length > 200 || !paths.every((p) => typeof p === 'string')) {
      throw new HttpError(400, 'paths must be an array of ≤200 strings')
    }
    for (const p of paths as string[]) {
      if (!p || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.split(/[\\/]/).includes('..')) {
        throw new HttpError(400, `mention paths must be relative, got ${JSON.stringify(p)}`)
      }
    }
    const { join, resolve } = await import('node:path')
    const { stat } = await import('node:fs/promises')
    const stats = await Promise.all((paths as string[]).map(async (path) => {
      try {
        const s = await stat(resolve(info.cwd!, join(info.cwd!, path)))
        return { path, exists: true, isDir: s.isDirectory() }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') log.debug(`mention-stat ${path}: ${code ?? err}`)
        return { path, exists: false, isDir: false }
      }
    }))
    return c.json({ stats })
  })
```

Note: `resolve(info.cwd!, join(info.cwd!, path))` normalizes away internal `.` segments; the `..` rejection above already blocks traversal. Keep the join+resolve so an escaped result is impossible even if the validator is later edited — if you add the extra safety check, compare `resolved.startsWith(info.cwd + sep)` only if the codebase's file-search route does the same; match its posture, don't invent a new one.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run server/routes/sessions-mention-stat.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Typecheck + commit**

Run: `npx tsc -p tsconfig.node.json --noEmit && npx eslint server/routes/sessions.ts server/routes/sessions-mention-stat.test.ts`
Expected: clean.

```bash
git add server/routes/sessions.ts server/routes/sessions-mention-stat.test.ts
git commit -m "feat(server): add per-session mention-stat batch probe route" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: `useMentionStat` hook + context

**Files:**
- Create: `src/hooks/useMentionStat.ts`
- Create: `src/components/message-list/mention-stat-context.ts`
- Test: `src/hooks/useMentionStat.test.ts`

**Interfaces:**
- Consumes: `useApi().post<T>(path, body)` (src/hooks/useApi.ts); `useWsHub()` with `hub.subscribe(sessionId)` / `hub.addSessionListener(sessionId, cb)` (listener shape copied from `useGitStatus.ts:47-68`); the Task 1 endpoint.
- Produces (exact names later tasks use):
  ```ts
  export type MentionStat = { exists: boolean; isDir: boolean }
  export interface MentionStatValue {
    readonly stats: ReadonlyMap<string, MentionStat>   // known results only
    request: (paths: readonly string[]) => void        // idempotent registration; stable identity
  }
  export function useMentionStatValue(sessionId: string | undefined): MentionStatValue
  export const MentionStatCtx: Context<MentionStatValue | null>
  export function useMentionStats(): MentionStatValue | null
  ```

- [ ] **Step 1: Write the failing hook tests**

`src/hooks/useMentionStat.test.ts` — happy-dom, `renderHook` from @testing-library/react, `vi.stubGlobal('fetch', …)` capturing POSTs to `/api/sessions/s1/mention-stat` and returning `{ stats: [...] }`; a hoisted listener state mocking `useWsHub`:

```ts
const hubState = vi.hoisted(() => ({ listeners: new Map<string, (frame: { kind: string }) => void>() }))
vi.mock('./useWsHub', () => ({
  useWsHub: () => ({
    subscribe: () => () => {},
    addSessionListener: (id: string, cb: (frame: { kind: string }) => void) => {
      hubState.listeners.set(id, cb)
      return () => hubState.listeners.delete(id)
    },
  }),
}))
```

Cases:

Boilerplate for every case: `vi.stubGlobal('fetch', fetchMock)` where
`fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, status: 200, json: async () => ({ stats: JSON.parse(String(init?.body)).paths.map((p: string) => ({ path: p, exists: true, isDir: false })) }) }))` — a plain Response-shaped object (useApi's post is what consumes it; if its current implementation inspects fields beyond `ok`/`json`, read `src/hooks/useApi.ts` first and mirror whatever its failure path checks), mounted via `renderHook(() => useMentionStatValue('s1'))` from @testing-library/react inside a bare tree (the hook touches only useApi + useWsHub).

```ts
it('batches paths requested in one 50 ms window into ONE POST', async () => {
  vi.useFakeTimers()
  const { result } = renderHook(() => useMentionStatValue('s1'))
  act(() => { result.current.request(['a.md']); result.current.request(['b.txt']) })
  await vi.advanceTimersByTimeAsync(60)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
  expect(url).toContain('/api/sessions/s1/mention-stat')
  expect(JSON.parse(String(init.body)).paths).toEqual(['a.md', 'b.txt'])
  vi.useRealTimers()
})

it('re-requesting a known path fires no fetch', async () => {
  // first batch resolves (advance timers + await microtask), then
  // request(['a.md']) again → fetchMock call count unchanged, stats.get('a.md') still set
})

it('in-flight paths coalesce — a second request while a batch is pending adds no duplicate', async () => {
  // fetchMock holds (never-resolving promise), request a.md twice through
  // different rows → still exactly one POST containing a.md once
})

it('failed POST parks its paths until invalidation or a fresh mount', async () => {
  fetchMock.mockRejectedValueOnce(new Error('down'))
  // request a.md → flush → rejection settles → request(['a.md']) again → NO new fetch
  // then hubState.listeners.get('s1')!({ kind: 'git-snapshot' }) → request(['a.md']) → fetch happens
})

it('git-snapshot frame clears the cache', async () => {
  // land a batch (stats.get('a.md') defined) → dispatch the frame → stats is empty again
})

it('result rows land keyed by the echoed path', async () => {
  // resolve with [{ path: 'a.md', exists: false, isDir: false }] → stats.get('a.md') toEqual({ exists: false, isDir: false })
})

it('request identity is stable across re-renders (rerender twice → one window)', async () => {
  const { result, rerender } = renderHook(() => useMentionStatValue('s1'))
  const first = result.current.request
  rerender()
  expect(result.current.request).toBe(first)
})
```

Use fake timers; remember `vi.useRealTimers()` in `afterEach`. Fetch assertions read `globalThis.fetch` mock call args (path `/api/sessions/s1/mention-stat`, method POST).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/hooks/useMentionStat.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the hook**

`src/hooks/useMentionStat.ts` (single Map state + ref-held queues; the provider lives at MessageList and renders once per session — keep the value cheap). The type is defined once in this file:

```ts
import { useCallback, useEffect, useRef, useState } from 'react'
import { useApi } from './useApi'
import { useWsHub } from './useWsHub'

export type MentionStat = { exists: boolean; isDir: boolean }

export interface MentionStatValue {
  readonly stats: ReadonlyMap<string, MentionStat>
  request: (paths: readonly string[]) => void
}

const DEBOUNCE_MS = 50

/**
 * Session-level coalescer for the mention card row. Paths requested inside one
 * DEBOUNCE_MS window (and not yet known/in flight/parked) go out as ONE POST
 * to /sessions/:id/mention-stat. A `git-snapshot` frame — the broadcast that
 * follows every Bash/Edit/Write mutation — clears the map; rows re-register
 * on their next effect run. A failed batch parks its paths until the next
 * invalidation or fresh mount, so a downed endpoint never becomes a loop.
 */
export function useMentionStatValue(sessionId: string | undefined): MentionStatValue {
  const api = useApi()
  const hub = useWsHub()
  const [stats, setStats] = useState<ReadonlyMap<string, MentionStat>>(() => new Map())
  const statsRef = useRef(stats); statsRef.current = stats
  const inFlight = useRef<Set<string>>(new Set())
  const parked = useRef<Set<string>>(new Set())
  const queue = useRef<Set<string>>(new Set())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(() => {
    timer.current = null
    const batch = [...queue.current]
    queue.current.clear()
    if (batch.length === 0 || !sessionId) return
    batch.forEach((p) => inFlight.current.add(p))
    void api
      .post<{ stats: Array<{ path: string; exists: boolean; isDir: boolean }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/mention-stat`,
        { paths: batch },
      )
      .then((res) => {
        const next = new Map(statsRef.current)
        for (const row of res.stats) {
          inFlight.current.delete(row.path)
          next.set(row.path, { exists: row.exists, isDir: row.isDir })
        }
        setStats(next)
      })
      .catch(() => {
        // Park: no re-render retry until the next invalidation or a fresh mount.
        for (const p of batch) {
          inFlight.current.delete(p)
          parked.current.add(p)
        }
      })
  }, [api, sessionId])

  const request = useCallback((paths: readonly string[]) => {
    let queued = false
    for (const p of paths) {
      if (statsRef.current.has(p) || inFlight.current.has(p) || parked.current.has(p) || queue.current.has(p)) continue
      queue.current.add(p)
      queued = true
    }
    if (queued && timer.current === null) timer.current = setTimeout(flush, DEBOUNCE_MS)
  }, [flush])

  // git-snapshot sink — same listener pattern as useGitStatus.ts (ref-guarded
  // so per-render closures never churn the subscription).
  useEffect(() => {
    if (!sessionId) return
    const offSub = hub.subscribe(sessionId)
    const offListener = hub.addSessionListener(sessionId, (frame) => {
      if (frame.kind !== 'git-snapshot') return
      parked.current.clear()
      setStats(new Map())
      // Rows re-request on their next effect; anything still mounted that
      // changed its path KEY flushes through the normal queue.
    })
    return () => { offSub(); offListener() }
  }, [hub, sessionId])

  // Clear the pending timer on unmount; in-flight results are harmless.
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])

  return useMemo(() => ({ stats, request }), [stats, request])
}
```

`src/components/message-list/mention-stat-context.ts` — follow the shape of `result-consumed-context.ts`:

```ts
import { createContext, useContext } from 'react'
import type { MentionStatValue } from '../../hooks/useMentionStat'

/** Session-level mention probe cache for the card rows. Provided by MessageList
 *  (one instance per Chat panel — the cache survives row unmount/remount from
 *  Virtuoso scrolling). Default null: rows outside a provider render with the
 *  unknown-state fallback and never fetch. */
export const MentionStatCtx = createContext<MentionStatValue | null>(null)

export function useMentionStats(): MentionStatValue | null {
  return useContext(MentionStatCtx)
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/hooks/useMentionStat.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck + commit**

Run: `npx tsc -p tsconfig.json --noEmit && npx eslint src/hooks/useMentionStat.ts src/hooks/useMentionStat.test.ts src/components/message-list/mention-stat-context.ts`

```bash
git add src/hooks/useMentionStat.ts src/hooks/useMentionStat.test.ts src/components/message-list/mention-stat-context.ts
git commit -m "feat(ui): coalesce mention-existence probes behind git-snapshot invalidation" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: `MentionCardRow` component

**Files:**
- Create: `src/components/message-list/MentionCardRow.tsx`
- Test: `src/components/message-list/MentionCardRow.test.tsx`

**Interfaces:**
- Consumes: Task 2's `useMentionStats()`; `useResourceLinkContext()`; `openMentionResource(openResource, sessionId, baseDir, path)` (`src/utils/mention-resource.ts`); `splitFilePath` + `shortenDir` (`src/utils/file-display`); `FileGlyph` + `fileGlyphOf` (`src/components/FileGlyph.tsx` / `src/utils/file-glyph.ts`); `IconFolder` (`src/components/icons/ToolIcons` — exists, line ~202).
- Produces: `export function MentionCardRow({ mentions }: { mentions: readonly { path: string; dir: boolean }[] })` — renders nothing for an empty list; dedupes by `path` internally (first occurrence wins).

- [ ] **Step 1: Write the failing component tests**

`src/components/message-list/MentionCardRow.test.tsx` (happy-dom). Mock the link context with the `linkState` hoist pattern from `WriteToolView.test.tsx`; provide `MentionStatCtx` with a controllable `MentionStatValue` (plain object + `request` spy + `stats` Map). Cases:

```tsx
it('renders one card per deduped mention, dir marker from the first occurrence', () => {
  const { container } = render(<Provider mentions={[{ path: 'a.md', dir: false }, { path: 'b.txt', dir: true }, { path: 'a.md', dir: true }]} />)
  const cards = container.querySelectorAll('.mention-card')
  expect(cards.length).toBe(2)
  expect(cards[0]!.querySelector('.file-card-name')!.textContent).toBe('a.md')
  expect(cards[0]!.querySelector('.file-glyph')!.textContent).toBe('M')
})

it('known-existing file: dir subtitle; known dir: folder glyph + parent subtitle; missing: Not found + muted', () => {
  // Provider stats: Map { 'a.md' → { exists: true, isDir: false };
  //                    'docs/deep' → { exists: true, isDir: true };
  //                    'gone.md' → { exists: false, isDir: false } }
  // mentions: [{path:'a.md',dir:false},{path:'docs/deep',dir:false},{path:'gone.md',dir:false}]
  // a.md (at cwd root) subtitle is '.' (no dir segment — see the fallback below)
  // docs/deep → card gets .mention-card-dir, its .file-glyph contains an svg (IconFolder), subtitle 'docs'
  // gone.md  → .mention-card-missing, subtitle 'Not found', .file-glyph textContent 'M' (letter kept)
})

it('unknown paths request() themselves once per path-key and show the dir fallback', () => {
  // stats empty → request spy called with ['a.md'] on mount;
  // rerender the same mention list → spy NOT called again (same key);
  // subtitle already shows the dir ('.' for a.md) — graceful pre-state
})

it('click dispatches openMentionResource for a present AND a missing mention (missing → read-failed frame is the answer)', () => {
  // fireEvent.click(card) → openResource called with fileResource(...) resolved from baseDir
  // same for the Not found card
})

it('renders nothing for an empty mention list', () => { /* container.innerHTML === '' */ })

it('is inert (div, no fetch request path needed) without a link context', () => {
  // linkState.value = null → .mention-card tagName 'DIV', click does not throw
})

it('carries data-text-interaction-exclude on the row (selection projection must skip card chrome)', () => {
  // row element has the attribute
})

it('title attribute carries the original full mention path', () => { /* includes 'docs/deep/a.md' */ })
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/message-list/MentionCardRow.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the component**

`src/components/message-list/MentionCardRow.tsx`:

```tsx
// One row per sent user message: compact two-line cards for every file the
// message @-mentions, with LIVE disk state (dir / Folder / Not found) probed
// through the session-level useMentionStat provider (see Task 2 of the plan /
// docs/superpowers/specs/2026-11-30-mention-file-cards-design.md).
//
// Display-duplication contracts, load-bearing comments:
//  - The inline prose chips stay the searchable surface: this row's text is
//    NOT in countMatches' space, and the row is data-text-interaction-exclude
//    so select-to-quote never swallows card chrome.
//  - Missing mentions are clickable on purpose: openMentionResource's
//    read-failed frame IS the answer to a dead reference.
```tsx
import { useEffect, useMemo } from 'react'
import { FileGlyph } from '../FileGlyph'
import { IconFolder } from '../icons/ToolIcons'
import { useResourceLinkContext } from '../../resources/ResourceLinkContext'
import { openMentionResource } from '../../utils/mention-resource'
import { splitFilePath, shortenDir } from '../../utils/file-display'
import { useMentionStats } from './mention-stat-context'

export interface MentionRef { path: string; dir: boolean }

function useDedupedMentions(mentions: readonly MentionRef[]) {
  return useMemo(() => {
    const seen = new Map<string, MentionRef>()
    for (const m of mentions) if (!seen.has(m.path)) seen.set(m.path, m)
    return [...seen.values()]
  }, [mentions])
}

export function MentionCardRow({ mentions }: { mentions: readonly MentionRef[] }) {
  const items = useDedupedMentions(mentions)
  const stat = useMentionStats()
  const key = useMemo(() => items.map((m) => m.path).join('\n'), [items])
  useEffect(() => {
    if (stat && items.length > 0) stat.request(items.map((m) => m.path))
    // stat.request has a stable identity; the joined-key memo means a
    // re-render with the same path set never re-registers (Task 2 dedupes
    // known/in-flight/parked anyway — this just keeps the effect quiet).
  }, [stat, key]) // eslint-disable-line react-hooks/exhaustive-deps
  if (items.length === 0) return null
  return (
    <div className="msg-mention-row" data-text-interaction-exclude="">
      {items.map((m) => <MentionCard key={m.path} mention={m} />)}
    </div>
  )
}

function MentionCard({ mention }: { mention: MentionRef }) {
  const stat = useMentionStats()
  const link = useResourceLinkContext()
  const known = stat?.stats.get(mention.path)
  const { dir, base } = splitFilePath(mention.path)
  // '.' is the cwd-root fallback: a path with no dir segment still needs a
  // non-empty second line (blank subtitles collapse the card's rhythm).
  const shortDir = (dir ? shortenDir(dir, 40) : '') || '.'
  const isDir = known ? known.isDir : mention.dir
  const missing = known !== undefined && !known.exists
  const subtitle = missing ? 'Not found' : shortDir
  // openMentionResource returns void and opens itself — exactly the chip's
  // call (UserMentionChip.tsx:50). A missing path rides the same route: the
  // preview's read-failed frame IS the answer to a dead reference.
  const open = () => {
    if (link) openMentionResource(link.openResource, link.sessionId, link.baseDir, mention.path)
  }
  const cls = `mention-card${missing ? ' mention-card-missing' : ''}${isDir && !missing ? ' mention-card-dir' : ''}`
  const inner = (
    <>
      {isDir && !missing
        ? <span className="file-glyph file-glyph-doc" aria-hidden="true"><IconFolder size={15} /></span>
        : <FileGlyph path={mention.path} />}
      <span className="file-card-text">
        <span className="file-card-name">{base || mention.path}</span>
        <span className="file-card-sub">{subtitle}</span>
      </span>
    </>
  )
  return link
    ? <button type="button" className={cls} title={mention.path} onClick={open}>{inner}</button>
    : <div className={cls} title={mention.path}>{inner}</div>
}
```

`.mention-card-dir` is a state marker only (no dedicated rule needed — the folder glyph's visual difference is the `IconFolder` svg itself, and `.file-glyph` centers it via inline-flex).

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/message-list/MentionCardRow.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit (styles land in Task 4; this commit is component + tests)**

```bash
git add src/components/message-list/MentionCardRow.tsx src/components/message-list/MentionCardRow.test.tsx
git commit -m "feat(ui): add MentionCardRow with dir/folder/not-found states" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Wiring + CSS + guards

**Files:**
- Modify: `src/components/MessageList.tsx` (wrap the transcript with `MentionStatCtx.Provider`; instantiate `useMentionStatValue(sessionId)` next to the existing `resultConsumedCtx` provider)
- Modify: `src/components/message-list/MessageView.tsx` (user branch: compute mentions from `userSegments`, append `<MentionCardRow>` after `renderUserBody(...)`, real-user path only — not `bash`)
- Modify: `src/styles/chat.css` (the `.msg-mention-row` / `.mention-card` block, next to `.msg-file-row`)
- Modify: `src/styles/radius-roles.test.ts` (add `.mention-card` to the `card` role selectors)
- Test: MessageView wiring case inside `src/components/message-list/MessageView.mention.test.tsx` (existing file — extend it)

**Interfaces:**
- Consumes: Task 2 (`useMentionStatValue`, `MentionStatCtx`), Task 3 (`MentionCardRow`, `MentionRef`).
- Produces: the visible end-to-end feature behind the existing panels.

- [ ] **Step 1: Write the failing wiring tests**

Extend `src/components/message-list/MessageView.mention.test.tsx` (follow that file's existing render harness for a user message):

```tsx
it('a sent message with mentions renders one card row below the prose, deduped, quote mentions excluded', () => {
  // message text: 'see @docs/a.md and @docs/a.md plus "@quoted @nope.md"'
  // expect exactly ONE .mention-card (a.md), and NO card for @nope.md (inside a quote segment)
  // the prose chip for @docs/a.md still renders (double display)
})

it('a message without mentions renders no .msg-mention-row', () => { /* expect(container.querySelector('.msg-mention-row')).toBeNull() */ })

it('bash-mode messages render no card row', () => { /* `!ls`-style message: chips may exist per current behavior, cards must not */ })
```

The wiring test wraps in `MentionStatCtx.Provider` with a stub `{ stats: new Map(), request: () => {} }` — unknown-state dir fallback, no fetch.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/message-list/MessageView.mention.test.tsx`
Expected: FAIL — no `.msg-mention-row` exists yet.

- [ ] **Step 3: Implement MessageView wiring**

In `MessageView.tsx` add `import { MentionCardRow, type MentionRef } from './MentionCardRow'`. In the user branch, after the `renderUserBody` closure and where its result is placed in the body JSX (grep the `renderUserBody(` call site in that file), compute once:

```ts
const mentionRefs: MentionRef[] = []
for (const seg of userSegments) {
  if (seg.type === 'mention') mentionRefs.push({ path: seg.path, dir: seg.dir })
}
```

and append, inside the same `.msg-body` flow and ONLY on the real-user (non-bash) path:

```tsx
{mentionRefs.length > 0 && <MentionCardRow mentions={mentionRefs} />}
```

In `MessageList.tsx`, next to where `ResultConsumedCtx.Provider` wraps the transcript:

```tsx
const mentionStat = useMentionStatValue(sessionId)
// ...
<MentionStatCtx.Provider value={mentionStat}>  {/* wraps the same subtree the result-consumed provider wraps */}
```

- [ ] **Step 4: Add CSS**

`src/styles/chat.css`, right after the `.msg-file-row`/`.msg-file-chip` cluster (the Write-card block follows nearby — reuse its `.file-glyph` tints, `.file-card-text`, `.file-card-name`, `.file-card-sub` classes; only NEW selectors get new rules, all composed of existing tokens — no new hex):

```css
/* --- Mention card row (compact file cards under a sent message) --------
   Display duplication of the inline chips: this text is NOT in the search
   space and is excluded from the selection projection (the component sets
   data-text-interaction-exclude). Cards are fit-content, capped like
   .msg-file-chip, so several sit side by side and wrap. */
.msg-mention-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1-5);
  margin-top: var(--space-1);
}

.mention-card {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  box-sizing: border-box;
  max-width: 320px;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-elev);
  color: var(--fg);
  text-align: left;
  font-family: inherit;
}

.mention-card .file-glyph {
  width: 22px;
  height: 22px;
  font-size: var(--fs-sm);
}

button.mention-card {
  cursor: pointer;
}

button.mention-card:hover {
  background: var(--btn-hover-bg);
}

.mention-card-missing .file-card-name {
  color: var(--fg-muted);
}

.mention-card-missing .file-glyph {
  background: color-mix(in srgb, var(--fg-muted) 16%, transparent);
  color: var(--fg-muted);
}

.mention-card-missing {
  border-color: color-mix(in srgb, var(--border) 60%, transparent);
}

.mention-card .file-card-name {
  font-size: var(--fs-sm);
}
```

(If `shortenDir` dir text overflows, `.file-card-sub` already ellipsizes from the Write-card block — no new rule needed.)

Add `.mention-card` to `radius-roles.test.ts`'s `card` selector list (with the comment noting it re-declares the card md role).

- [ ] **Step 5: Run every touched guard + suite**

Run:
```bash
npx vitest run src/components/message-list/MessageView.mention.test.tsx src/components/message-list/MentionCardRow.test.tsx src/components/tool-views/WriteToolView.test.tsx src/styles/radius-roles.test.ts src/styles/pill-anatomy.test.ts src/styles/card-btn-anatomy.test.ts
npx tsc -p tsconfig.json --noEmit
npx eslint src/components/MessageList.tsx src/components/message-list/MessageView.tsx src/components/message-list/MentionCardRow.tsx
```
Expected: all PASS/clean. Also confirm `git diff --stat` touches no chip/search files.

- [ ] **Step 6: Commit**

```bash
git add src/components/MessageList.tsx src/components/message-list/MessageView.tsx src/styles/chat.css src/styles/radius-roles.test.ts src/components/message-list/MessageView.mention.test.tsx
git commit -m "feat(ui): show live-state file cards under messages that mention paths" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: E2E invalidation proof

**Files:**
- Modify: `tests/browser/fixtures/app-panel-state-server.mjs` (fixture repo file + dedicated MENTION session + emitting handle branch)
- Modify: `tests/browser/file-reference.spec.ts` (one new case)

**Interfaces:**
- Consumes: the shipped feature (Tasks 1-4). Harness: `playwright.app.config.ts` webServer pair — the fixture server (`npx tsx tests/browser/fixtures/app-panel-state-server.mjs`, port 3467) + vite dev on 5186 serving `src/` directly (NO client build needed). Run: `npx playwright test --config playwright.app.config.ts file-reference.spec.ts -g "mention card"`.
- Mechanism facts to rely on (verified): the fixture repo is `mkdtemp`'d fresh per fixture process (deleting a file never poisons a rerun); `FixtureHandle` already branches per session id (`autoSettle = opts.id === QUOTE_SESSION_ID`, ~line 290) — add one more branch; the pump fires `scheduleGitBroadcast` when a mutating tool_use (`Bash` ∈ MUTATING_TOOL_NAMES) lands its tool_result, and the user-initiated git-write routes also broadcast.

- [ ] **Step 1: Extend the fixture server**

In `tests/browser/fixtures/app-panel-state-server.mjs`:

```js
// add to the writeTree(repoCwd, { … }) literal (~line 92):
'docs/kept.md': 'keep me mentioned\n',

// new dedicated session (same rationale as the PDF/quote sessions — the
// default handle never settles, so card tests need their own turn
// behavior). Pair the id with the spec file the way E/F ids are paired.
const MENTION_SESSION_ID = '33333333-3333-4333-8333-333333333333'
sessions.upsert({
  id: MENTION_SESSION_ID,
  provider: 'claude',
  title: 'Mention cards',
  cwd: repoCwd,
  createdAt: now - 200,
  lastActivityAt: now - 200,
})
```

In `class FixtureHandle` (read its full current body first, ~line 283 onward, and mirror the exact frame shape its existing `autoSettle` branch pushes — same `output.push(...)` channel, same SDK message envelope):

```js
this.rmOnSecondTurn = opts.id === MENTION_SESSION_ID
this.turns = 0
// in enqueueUserMessage: increment turns; when rmOnSecondTurn && turns === 2,
// push (before the result frame) an assistant message carrying
//   { type: 'tool_use', id: 'tu-e2e-rm', name: 'Bash',
//     input: { command: 'rm docs/kept.md', description: 'Delete the mentioned file' } }
// then a user message carrying the matching tool_result:
//   { type: 'tool_result', tool_use_id: 'tu-e2e-rm', content: 'deleted', is_error: false }
// then the same success result frame the autoSettle branch pushes.
// The pump's mutating-tool detection then fires scheduleGitBroadcast —
// THIS is the frame the spec is testing the client reaction to.
```

- [ ] **Step 2: Write the failing spec case**

In `tests/browser/file-reference.spec.ts`, reuse the file's existing helpers (`openSession`, the editor/composer typing flow of the first test — copy how it settles a mention chip and sends):

```ts
const M = '33333333-3333-4333-8333-333333333333'

test('reference: mention card row shows dir, flips to Not found after a Bash rm turn', async ({ page }) => {
  await openSession(page, M)
  // 1. Compose a message whose prose ends in the @docs/kept.md mention (drive
  //    the picker like the first test does), send it.
  // 2. One card:
  const card = page.locator('.msg-mention-row .mention-card')
  await expect(card).toHaveCount(1)
  await expect(card.locator('.file-card-name')).toHaveText('kept.md')
  await expect.poll(async () => (await card.locator('.file-card-sub').textContent()), 'probe settles to dir subtitle').toBe('docs')
  // 3. Send any second message (text is irrelevant; the fixture handle's
  //    second turn emits the Bash rm tool_use + tool_result + result).
  // 4. The git-snapshot frame must flip the card WITHOUT a reload:
  await expect(card).toHaveClass(/mention-card-missing/, { timeout: 10_000 })
  await expect(card.locator('.file-card-sub')).toHaveText('Not found')
  // 5. Double display survives: the inline prose chip is still there.
  await expect(page.locator('.msg-body .msg-mention-chip')).toContainText('@docs/kept.md')
})
```

(The exact chip class/serialization the prose renders: match what the FIRST existing test asserts after sending — reuse its selectors.)

- [ ] **Step 3: Run it**

Run: `npx playwright test --config playwright.app.config.ts file-reference.spec.ts -g "mention card"`
Expected: PASS. If step 4 never flips: the chain to inspect in order — (a) fixture pushes frames in the order the pump expects, (b) server log shows `git-snapshot` broadcast (`mcp__appdebug__logs` or the fixture stdout), (c) hook listener registered (`hub.subscribe` + `addSessionListener` ran for M), (d) no parked-masking (a probe POST failure parks; check the POST 200 in the network log). Debug with temporary logs, remove before commit.

- [ ] **Step 4: Regression-run the harness neighbors**

Run: `npx playwright test --config playwright.app.config.ts file-reference.spec.ts select-to-quote.spec.ts`
Expected: all PASS (the fixture changes are additive; the quote session's settling path must be untouched).

- [ ] **Step 5: Commit**

```bash
git add tests/browser/fixtures/app-panel-state-server.mjs tests/browser/file-reference.spec.ts
git commit -m "test(e2e): prove mention-card Not found flip on git-snapshot invalidation" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: Close-out — notes, full gates, final review

**Files:**
- Create: `.agents/notes/implemented/feature/2026-11-30-mention-file-cards.md`
- Modify: `docs/superpowers/specs/2026-11-30-mention-file-cards-design.md` (`Status: proposed` → `Status: implemented`, add `Decision record:` link — the select-to-quote spec shows the exact header shape)

- [ ] **Step 1: Write the decision record**

Follow `.agents/notes/README.md` implemented-skeleton: `# Agent Note: …` / `Status: implemented` / `## Problem` / `## Decision` / `## Alternatives considered` (per-message probes; git-status inference; chip-only restyle; static subtitles — each with the loss) / `## Consequences` (stale-until-next-mutation window, @bob-as-Not-found, one batched request per scroll reveal). Cross-link the Write-card note (`2026-11-29-write-compact-file-card.md`) — same glyph system, deliberately opposite subtitle policy (static history vs live reference), and say why.

- [ ] **Step 2: Full gates**

```bash
npm run typecheck   # if it errors ONLY in files outside this plan's diff (concurrent-session scratch), note it and run the per-project checks the Write-card work used
npm run test        # same attribution discipline
npm run lint
npm run verify:agent-notes
```
Expected: clean for this plan's surface; any failure in files this plan never touched is attributable to the concurrent session — record, don't fix.

- [ ] **Step 3: code-review the full diff (CLAUDE.md gate)**

Run the `code-review` skill on the complete feature diff (Tasks 1-5). Verify every finding against the code before changing anything; re-review any non-trivial fix.

- [ ] **Step 4: Commit**

```bash
git add .agents/notes/implemented/feature/2026-11-30-mention-file-cards.md docs/superpowers/specs/2026-11-30-mention-file-cards-design.md
git commit -m "docs: record the mention file cards decision" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```
