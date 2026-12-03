# Native Async-Orchestration Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the native provider's async-orchestration tool surface to parity with the pinned Claude CLI (2.1.311): the Task* checklist family, model-initiated backgrounding, a model-facing TaskStop, completion notification injection, and Monitor.

**Architecture:** Three phases sharing one new mechanism. Phase A adds the Task* tools over a per-session task store rebuilt from the neutral log (the transcript is the persistence, matching the host's existing fold). Phase B adds model-initiated backgrounding + TaskStop and redesigns background-completion delivery as a content-classified `<task-notification>` user injection that the host pump already stamps/folds/hides. Phase C builds Monitor on that same injection mechanism, with mid-turn round-boundary delivery for promptness. The neutral core stays SDK-free; all SDK projection stays in the host adapter.

**Tech Stack:** TypeScript, Node 20, vitest (Node env for server), the native vocabulary/session-log/loop modules, the existing host `shared/task-list.ts` fold and `session-pump.ts` notification path.

**Spec:** Self-contained. Design grounded in the 2026-11-27 native-vs-CLI tool-surface breakdown and the wake-mechanism verification (this session). Related context: `docs/superpowers/specs/2026-11-27-native-plugin-parity-design.md`.

## Global Constraints

- Neutral core purity: `server/providers/native/vocabulary/neutrality.test.ts` bans SDK / `agent-message` / host-frame imports (value AND type-only) in core production files; `native/host-free.test.ts` bans host-domain service imports. New core files import ONLY neutral `shared/*` + Node builtins + sibling vocabulary/core. SDK projection lives in `native-host-frame-adapter.ts` / `native-host-adapters.ts`.
- Logging: every module declares `const log = createLogger('scope')`; no bare `console.*` for diagnostics.
- No defensive fallbacks for unobserved failures; real errors throw/reject loudly (CLAUDE.md).
- CSS/theme rules are irrelevant here (server-only change) except the client verification tasks, which touch no styles.
- Tool guidance rides `ToolDef.guidance` + `promptOrder` (auto-rendered by `renderSystem`); do not hand-write prompt sections elsewhere.
- The host fold assigns task ids by parsing `#N` from the TaskCreate tool_result text (`shared/task-list.ts:261` `parseTaskId`, regex `/#(\d+)/`). Native TaskCreate results MUST contain `Task #<n> created successfully: <subject>`.
- `classifyUserFrameOrigin` classifies a `<task-notification>` user frame by CONTENT (`shared/user-frames.ts:352`), before any marker check. Native injections need no synthetic marker; the XML body is the classification key.
- Tests: server unit/e2e run in Node. Follow the existing native e2e harness pattern (`e2e-background.test.ts`, `hooks/rewake.test.ts` `wakeHarness`): scripted `_testStream` rounds, real provider, frame collection.
- Every task ends with a review against its own diff before commit (CLAUDE.md: never commit unreviewed code).

## Review Focus

- A background task completing while a user turn is active must not corrupt that turn, and its notification must still deliver at the next idle window (verified hook-wake contract; the new task-notification kind must inherit it).
- A TaskCreate whose tool_result has not landed yet must render as a provisional entry, then resolve to `#N` — never a duplicate or a lost task (host fold `pending:<toolUseId>` path).
- Restart/resume must rebuild native task state and Monitor-less task records from the log identically to the live view (no divergence between in-memory store and disk fold).
- A Monitor emitting many lines quickly must not spawn one model turn per line (batching) nor starve user input (user turns always win the pump).
- `stop_hook_active` must be `false` on a task-notification/Monitor continuation turn and `true` on a hook-rewake turn — a rewake Stop hook that checks the flag must still terminate (no infinite re-wake).
- Interrupt/stop must leave pending notifications deliverable (CLI parity), but a destroyed session must drop them without hanging teardown.

## Design Decisions (verified, this session)

These are the load-bearing facts the plan argues from. Marked **[call]** where I chose rather than the user.

1. **Task* fold is provider-agnostic.** `shared/task-list.ts` `buildTaskStateMap` reads TaskCreate/TaskUpdate tool_use inputs + the create's tool_result text. The client window fold works on any provider's SDK-shaped frames. Only TaskCreate/TaskUpdate mutate state; TaskGet/TaskList are pure queries. **[call]** Native keeps a richer per-session store (blocks/blockedBy/owner/metadata) for TaskGet/TaskList parity, rebuilt from the log on resume; the host fold only needs the `#N` result text.
2. **The disk snapshot is CLI-JSONL-only today.** `deriveTaskListForSession` (`tasklist-state.ts:257`) uses `findTranscriptFile` + `jsonlPageCache`. Native needs a provider-aware branch reading the neutral log via the existing `transcript.projectEventToSdkLine` port (`native-host-adapters.ts:116`). **[call]** Add the native seam rather than accept window-fold-only degradation.
3. **Completion injection rides the existing pump path.** A neutral user conversation frame whose body is `<task-notification>…</task-notification>` is classified `task-notification` by content, stamped, folded into `session.tasks`, ringed, broadcast (`session-pump.ts:1267-1280`), and hidden on disk replay by `classifyTaskNotificationInjection`. No new host code. The current live-only `task/notification` operational frame stays (TasksPanel roster); the user injection is added for model delivery. The two folds are idempotent upserts by taskId/toolUseId.
4. **The wake queue is safe to share but the payload type is not.** `hookRewakes` delivery (idle-only, user-priority, mid-turn wait) is tested (`hooks/rewake.test.ts`). `HookWake.stopHookActive` is a hardcoded `true` literal (`hooks/rewake.ts:32`) — correct for hook feedback, WRONG for task notifications. **[call]** Generalize the queue item to a discriminated union; task-notification kind carries `stopHookActive:false` and an XML body, and emits the user injection frame (hook-rewake keeps its informational-banner-only shape).
5. **Model-initiated backgrounding needs a loop hook.** Tools get `ToolContext` (cwd/signal/toolUseId/historyKey), not the task manager; the loop owns `tasks`. **[call]** Add `backgroundable.shouldBackground?(input): boolean`; the loop auto-detaches via `tasks.background(call.id)` right after `runForeground` starts. Bash: `run_in_background === true`. Agent: `run_in_background !== false` (CLI default true).
6. **Monitor promptness needs mid-turn delivery.** The idle-only wake queue waits for full turn settlement — unacceptable for Monitor during a long turn. **[call]** Add a round-boundary injection drain in the loop (sibling to `drainSupplement`) for task-notification/Monitor injections; hook-rewakes stay idle-only. Events batch before enqueue.
7. **[call]** Stop/interrupt does NOT withdraw pending notifications (CLI parity). Destroy drops them (live-only queue, like the CLI's in-memory notification queue).
8. **[call]** TaskStop accepts `task_id` only for native (named-agent addressing needs the named-agent feature, out of scope). It wraps `NativeTaskManager.stop`, which requires a backgrounded task.

## File Structure

**Phase A — Task* family**
- Create `server/providers/native/task-store.ts` — `NativeTaskStore` (sequential ids, full record, live mutation) + `foldNativeTaskEvents` (resume rebuild from neutral events).
- Create `server/providers/native/tools/task-create.ts`, `task-update.ts`, `task-get.ts`, `task-list.ts` — the four ToolDefs.
- Create `server/providers/native/task-store.test.ts`, `tools/task-tools.test.ts`.
- Modify `server/providers/native/native-session.ts` — own the store per session (beside `todoWriteTool`, ~830), rebuild on resume, register tools in `buildFullTools` (~1998).
- Modify `server/tasklist-state.ts` — provider-aware native derive branch.
- Create `server/providers/native/e2e-task-list.test.ts` — live fold + reopen snapshot.

**Phase B — Background parity**
- Modify `server/providers/native/tools/types.ts` — `backgroundable.shouldBackground?`.
- Modify `server/providers/native/loop.ts` (~464) — auto-detach on `shouldBackground`.
- Modify `server/providers/native/tools/bash.ts` — `run_in_background` param + `shouldBackground`.
- Modify `server/providers/native/subagent.ts` — `run_in_background` param + `shouldBackground` (default true).
- Create `server/providers/native/tools/task-stop.ts` + test.
- Modify `server/providers/native/hooks/rewake.ts` — generalize queue item to `PendingInjection` union (or add a sibling type); keep `HookWake` for the hook kind.
- Modify `server/providers/native/task-manager.ts` — add an injection sink callback; backgrounded settle enqueues a task-notification injection.
- Modify `server/providers/native/native-session.ts` — wire the sink; pumpLoop wake branch handles both kinds; task-notification builds XML body + emits user injection frame + `initialStopHookActive:false`.
- Create `server/providers/native/e2e-notification-injection.test.ts`.

**Phase C — Monitor**
- Modify `server/providers/native/vocabulary/live-frame.ts` (~78) — `task/started.taskType` add `'local_monitor'`.
- Modify `server/providers/native-host-frame-adapter.ts` — project `local_monitor`.
- Modify `shared/tasks.ts` (~62) — `TASK_TYPE_ALIASES` add `local_monitor: 'monitor'`.
- Create `server/providers/native/tools/monitor.ts` + `monitor.test.ts` — command/ws spawn, line-buffered events, timeout, batching.
- Modify `server/providers/native/loop.ts` — round-boundary injection drain (mid-turn delivery).
- Modify `server/providers/native/native-session.ts` — register Monitor; Monitor task records in NativeTaskManager.
- Modify `server/providers/native/task-manager.ts` — widen `NativeTaskMetadata.taskType` to include `'monitor'`; map to `local_monitor` on emission.
- Create `server/providers/native/e2e-monitor.test.ts`.

**Cross-cutting**
- Modify `neutrality.test.ts` / `host-free.test.ts` allowlists if new core files need a sibling import.
- Create `.agents/notes/implemented/feature/2026-11-27-native-async-orchestration-parity.md` — decision record.

---

## Phase A — Task* checklist family

### Task 1: Native task store + TaskCreate/TaskUpdate tools

**Files:**
- Create: `server/providers/native/task-store.ts`
- Create: `server/providers/native/tools/task-create.ts`, `server/providers/native/tools/task-update.ts`
- Test: `server/providers/native/task-store.test.ts`, `server/providers/native/tools/task-tools.test.ts`

**Interfaces:**
- Consumes: neutral `NativeSessionEvent` (vocabulary), `ToolDef`/`ToolInputError` (`tools/types.ts`), `shared/task-list.ts` `parseTaskId` (for the rebuild fold's id parsing).
- Produces:
  - `interface NativeTaskRecord { id: string; subject: string; description: string; status: 'pending'|'in_progress'|'completed'; activeForm?: string; blocks: string[]; blockedBy: string[]; owner?: string; metadata?: Record<string, unknown> }`
  - `class NativeTaskStore { create(input: { subject: string; description: string; activeForm?: string; metadata?: Record<string, unknown> }): NativeTaskRecord; update(taskId: string, patch: TaskUpdatePatch): { success: boolean; taskId: string; updatedFields: string[]; statusChange?: { from: string; to: string }; error?: string }; get(taskId: string): NativeTaskRecord | null; list(): NativeTaskRecord[]; rebuild(events: readonly NativeSessionEvent[]): void }`
  - `TaskUpdatePatch` mirrors `TaskUpdateInput` (`subject?/description?/activeForm?/status?/addBlocks?/addBlockedBy?/owner?/metadata?`; `status:'deleted'` removes).
  - `createTaskCreateTool(store: NativeTaskStore): ToolDef` — name `TaskCreate`, schema `{ subject, description, activeForm?, metadata? }` (required subject/description), `guidance` + `promptOrder`, result text `Task #${id} created successfully: ${subject}`.
  - `createTaskUpdateTool(store: NativeTaskStore): ToolDef` — name `TaskUpdate`, schema mirrors `TaskUpdateInput`, result JSON `{ success, taskId, updatedFields, statusChange? }`.

- [ ] **Step 1: Write the failing store test**

`task-store.test.ts`: `create` assigns sequential numeric ids ("1","2",…) and stores the full record; `update` mutates status/subject and merges addBlocks/addBlockedBy (dedup), `status:'deleted'` removes; `get`/`list` reflect mutations; `rebuild` over a synthetic neutral event sequence (TaskCreate tool_use + tool_result carrying `Task #1 created successfully: X`, then TaskUpdate tool_use) reproduces the same state as live mutation. Assert id parsing uses the result text, not the input.

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run server/providers/native/task-store.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `task-store.ts`**

`NativeTaskStore` holds a `Map<string, NativeTaskRecord>` + a monotone counter. `rebuild` folds neutral events: index tool_result text by toolCallId, walk assistant tool_use blocks for TaskCreate (parse `#N` from the matching result via `parseTaskId`) and TaskUpdate (apply patch). Retain blocks/blockedBy/owner/metadata from inputs (richer than the host fold). No SDK imports.

- [ ] **Step 4: Run the store test to verify it passes**

Run: `npx vitest run server/providers/native/task-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing tool tests**

`tools/task-tools.test.ts`: TaskCreate `run` returns text matching `/Task #1 created successfully: Deploy/` and the store holds the record; TaskUpdate `run` with `{taskId:'1', status:'completed'}` returns `{success:true, statusChange:{from:'pending',to:'completed'}}`; TaskUpdate on an unknown id returns `{success:false, error}` (soft isError, not a throw); input validation throws `ToolInputError` on missing subject.

- [ ] **Step 6: Run to verify fails, then implement the two tools**

Run: `npx vitest run server/providers/native/tools/task-tools.test.ts` → FAIL.
Implement `task-create.ts`/`task-update.ts` as thin ToolDefs over the store. Guidance: TaskCreate "Create a structured task; the result carries its #N id."; TaskUpdate "Update a task by its #N id; status 'deleted' removes it." `promptOrder` near TodoWrite (180).

- [ ] **Step 7: Run tests to verify pass**

Run: `npx vitest run server/providers/native/task-store.test.ts server/providers/native/tools/task-tools.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add server/providers/native/task-store.ts server/providers/native/tools/task-create.ts server/providers/native/tools/task-update.ts server/providers/native/task-store.test.ts server/providers/native/tools/task-tools.test.ts
git commit -m "feat(native): task store + TaskCreate/TaskUpdate tools"
```

### Task 2: TaskGet/TaskList query tools

**Files:**
- Create: `server/providers/native/tools/task-get.ts`, `server/providers/native/tools/task-list.ts`
- Test: `server/providers/native/tools/task-tools.test.ts` (extend)

**Interfaces:**
- Consumes: `NativeTaskStore` (Task 1).
- Produces: `createTaskGetTool(store): ToolDef` (name `TaskGet`, schema `{ taskId }`, result JSON `{ task: { id, subject, description, status, blocks, blockedBy } | null }`); `createTaskListTool(store): ToolDef` (name `TaskList`, schema `{}`, result JSON `{ tasks: [{ id, subject, status, owner?, blockedBy }] }`). Both `readOnlyHint: true`.

- [ ] **Step 1: Write failing tests**

Extend `task-tools.test.ts`: TaskGet on an existing id returns the full record incl. blocks/blockedBy; on unknown id returns `{task:null}`; TaskList returns all records in creation order with owner/blockedBy. Assert both are `readOnlyHint:true` and non-backgroundable.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/tools/task-tools.test.ts`
Expected: FAIL — tools not found.

- [ ] **Step 3: Implement the two query tools**

Thin reads over `store.get`/`store.list`, JSON-stringified results. Guidance: TaskGet "Read one task by #N id."; TaskList "List all tasks with status and dependencies."

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/tools/task-tools.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/tools/task-get.ts server/providers/native/tools/task-list.ts server/providers/native/tools/task-tools.test.ts
git commit -m "feat(native): TaskGet/TaskList query tools"
```

### Task 3: Register Task* tools + live client fold verification

**Files:**
- Modify: `server/providers/native/native-session.ts` (store ownership ~830, `buildFullTools` ~1998, resume rebuild)
- Test: `server/providers/native/e2e-task-list.test.ts`

**Interfaces:**
- Consumes: the four tool factories (Tasks 1–2), `NativeTaskStore`, the session's neutral log.
- Produces: native sessions expose TaskCreate/TaskGet/TaskList/TaskUpdate in `buildFullTools`; the store rebuilds from the log on resume.

- [ ] **Step 1: Write the failing e2e test**

`e2e-task-list.test.ts` (wakeHarness pattern): script a round whose assistant emits a TaskCreate tool_use, then a tool_result round. Drive the tool loop (real tools, scripted model). Assert the emitted SDK frames include a TaskCreate tool_use + a tool_result whose text contains `Task #1`, and that `buildTaskStateMap` over the collected frames yields one task with subject/status. Assert the PROVISIONAL path: folding frames where the create's tool_result has NOT landed yields a `pending:<toolUseId>` entry with `provisional:true`, which resolves to `#1` once the result frame is added. Then script a TaskUpdate to completed and assert the fold reflects it.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/e2e-task-list.test.ts`
Expected: FAIL — TaskCreate not in the tool list.

- [ ] **Step 3: Wire the store + tools into the session**

Own `this.taskStore = new NativeTaskStore()` beside `todoWriteTool`. In `buildFullTools`, push the four tools (main AND nested lists, like Agent/Task). On resume rebuild, call `taskStore.rebuild(neutralEventsOf(log))` after the log loads. Keep TodoWrite registered (CLI carries both families).

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/e2e-task-list.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/native-session.ts server/providers/native/e2e-task-list.test.ts
git commit -m "feat(native): register Task* tools + resume rebuild"
```

### Task 4: tasklist native derive seam

**Files:**
- Modify: `server/tasklist-state.ts` (`deriveTaskListForSession`)
- Test: `server/tasklist-state.test.ts` (extend or create)

**Interfaces:**
- Consumes: the native `transcript.projectEventToSdkLine` port (`native-host-adapters.ts:116`), the native log reader, `deriveTaskListFromLines` (existing).
- Produces: `deriveTaskListForSession` returns the authoritative snapshot for native sessions (not just CLI).

- [ ] **Step 1: Write the failing test**

Create a native session fixture log with TaskCreate/TaskUpdate neutral events; call the native derive path; assert the snapshot matches `deriveTaskListFromLines` over the projected SDK lines (id parsed from result text, stale boundary computed). Assert a CLI session still derives unchanged (regression).

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/tasklist-state.test.ts`
Expected: FAIL — native session returns `{rev:0,tasks:[]}`.

- [ ] **Step 3: Add the provider-aware branch**

`deriveTaskListForSession` resolves the session's provider. For native, read the neutral log events, project each via `projectEventToSdkLine`, keep renderable user/assistant lines, fold with `deriveTaskListFromLines`. Reuse the existing native history read path rather than a second parser. The manager passes the provider/transcript port in (extend the call site `session-manager.ts:8415` minimally).

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/tasklist-state.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/tasklist-state.ts server/tasklist-state.test.ts server/session-manager.ts
git commit -m "feat(native): tasklist authoritative snapshot derive seam"
```

---

## Phase B — Background semantics parity

### Task 5: Model-initiated backgrounding

**Files:**
- Modify: `server/providers/native/tools/types.ts` (`backgroundable`)
- Modify: `server/providers/native/loop.ts` (~464)
- Modify: `server/providers/native/tools/bash.ts`, `server/providers/native/subagent.ts`
- Test: `server/providers/native/e2e-background.test.ts` (extend)

**Interfaces:**
- Consumes: `NativeTaskManager.background(toolUseId)` (existing).
- Produces: `backgroundable.shouldBackground?(input: In): boolean`; Bash/Agent schemas gain `run_in_background?: boolean`.

- [ ] **Step 1: Write the failing e2e test**

Extend `e2e-background.test.ts`: a Bash call with `run_in_background:true` detaches WITHOUT any host `backgroundTasks()` call — the tool_result acknowledgement contains `TaskOutput` and a `task/started` frame with `isBackgrounded:true` is emitted; the parent turn continues. An Agent call with no `run_in_background` defaults to background; with `run_in_background:false` it stays foreground.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/e2e-background.test.ts`
Expected: FAIL — Bash stays foreground.

- [ ] **Step 3: Add `shouldBackground` + loop auto-detach**

`types.ts`: add `shouldBackground?(input: In): boolean` to `backgroundable`. `loop.ts`: after `tasks.runForeground(...)` is invoked (it returns the loop promise), if `backgroundable.shouldBackground?.(toolInput)` call `tasks.background(call.id)` synchronously. Bash schema adds `run_in_background`; `shouldBackground: (i) => i.run_in_background === true`. Agent schema adds `run_in_background`; `shouldBackground: (i) => i.run_in_background !== false`.

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/e2e-background.test.ts`
Expected: PASS (existing host-detach tests still green).

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/tools/types.ts server/providers/native/loop.ts server/providers/native/tools/bash.ts server/providers/native/subagent.ts server/providers/native/e2e-background.test.ts
git commit -m "feat(native): model-initiated run_in_background for Bash/Agent"
```

### Task 6: TaskStop model tool

**Files:**
- Create: `server/providers/native/tools/task-stop.ts`
- Modify: `server/providers/native/native-session.ts` (`buildFullTools`)
- Test: `server/providers/native/tools/task-stop.test.ts`, `e2e-background.test.ts` (extend)

**Interfaces:**
- Consumes: `NativeTaskManager.stop(taskId): Promise<void>` (existing; throws on unknown/non-background).
- Produces: `createTaskStopTool(tasks: NativeTaskManager): ToolDef` — name `TaskStop`, schema `{ task_id: string }`.

- [ ] **Step 1: Write the failing test**

`task-stop.test.ts`: stopping a backgrounded task resolves and the record settles `stopped`; stopping an unknown id returns a soft isError result (not a throw); stopping a non-backgrounded id returns a soft isError. e2e: a model TaskStop call on a detached Bash settles it and emits a `task/notification` with status `stopped`.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/tools/task-stop.test.ts`
Expected: FAIL — tool not found.

- [ ] **Step 3: Implement + register**

`task-stop.ts` wraps `tasks.stop`, catching the unknown/not-backgrounded errors into `{ text, isError:true }`. Register in `buildFullTools`. Guidance: "Stop a background task by its task_id."

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/tools/task-stop.test.ts server/providers/native/e2e-background.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/tools/task-stop.ts server/providers/native/native-session.ts server/providers/native/tools/task-stop.test.ts server/providers/native/e2e-background.test.ts
git commit -m "feat(native): model-facing TaskStop tool"
```

### Task 7: Completion notification injection

**Files:**
- Modify: `server/providers/native/hooks/rewake.ts` (generalize queue item)
- Modify: `server/providers/native/task-manager.ts` (injection sink)
- Modify: `server/providers/native/native-session.ts` (wire sink; pumpLoop wake branch; XML body + emit injection frame)
- Test: `server/providers/native/e2e-notification-injection.test.ts`, `hooks/rewake.test.ts` (regression)

**Interfaces:**
- Consumes: `classifyUserFrameOrigin` content path (host, no change), `NativeTaskManager` settle branch.
- Produces:
  - `type PendingInjection = { kind: 'hook-rewake'; wake: HookWake } | { kind: 'task-notification'; notification: TaskNotificationFacts }`
  - `interface TaskNotificationFacts { taskId: string; toolUseId?: string; description: string; status: 'completed'|'failed'|'stopped'; result: string; events?: string[] }`
  - `taskNotificationXml(facts): string` — builds `<task-notification><task-id>…</task-id><summary>…</summary>[<tool-use-id>…</tool-use-id>]<result>…</result>[<event>…</event>…]</task-notification>` matching `shared/user-frames.ts` parsing.
  - `NativeTaskManager` constructor gains an optional `inject?: (n: TaskNotificationFacts) => void`; backgrounded settle calls it.

- [ ] **Step 1: Write the failing e2e test**

`e2e-notification-injection.test.ts`: detach a Bash (host or model), let it settle while idle. Assert a USER frame is emitted whose leading text matches `<task-notification>` and carries the result; the next model round's request messages contain that XML; a hook-rewake wake in the same session still emits only an informational banner (no user frame) and its Stop dispatch carries `stop_hook_active:true`, while the notification turn's carries `false`. Assert interrupt/stop semantics: a notification pending behind an interrupted turn still delivers at the next idle window (not withdrawn); `destroy()` with a pending notification drops it and resolves without hanging.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/e2e-notification-injection.test.ts`
Expected: FAIL — no user injection frame.

- [ ] **Step 3: Generalize the queue + wire the sink**

`rewake.ts`: add `PendingInjection` union; keep `HookWake` unchanged for the hook kind. `native-session.ts`: rename `hookRewakes` items to `PendingInjection`; `enqueueHookWake` wraps `{kind:'hook-rewake', wake}`; add `enqueueTaskNotification` wrapping `{kind:'task-notification', notification}`. Wire `NativeTaskManager.inject` to it. In the pumpLoop wake branch: hook-rewake keeps current behavior; task-notification builds `taskNotificationXml`, creates the neutral user message, persists it, EMITS it as a conversation frame (so the host pump classifies/stamps/folds), and runs the turn with `initialStopHookActive:false`. The live `task/notification` operational frame still emits (TasksPanel); the injection is additional.

- [ ] **Step 4: Run to verify passes + hook regression**

Run: `npx vitest run server/providers/native/e2e-notification-injection.test.ts server/providers/native/hooks/rewake.test.ts`
Expected: PASS (all 19 rewake tests still green; the win32 `ran.flag` timing flake may need a retry).

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/hooks/rewake.ts server/providers/native/task-manager.ts server/providers/native/native-session.ts server/providers/native/e2e-notification-injection.test.ts
git commit -m "feat(native): background completion as content-classified task-notification injection"
```

---

## Phase C — Monitor

### Task 8: Monitor task type through vocabulary + host

**Files:**
- Modify: `server/providers/native/vocabulary/live-frame.ts` (~78)
- Modify: `server/providers/native-host-frame-adapter.ts` (task/started projection)
- Modify: `shared/tasks.ts` (~62 `TASK_TYPE_ALIASES`)
- Test: `vocabulary/live-frame.test.ts`, `native-host-frame-adapter.test.ts`, `shared/tasks.test.ts` (extend)

**Interfaces:**
- Produces: `task/started.taskType` accepts `'local_monitor'`; the adapter projects it; `normalizeTaskType` maps `local_monitor → 'monitor'`.

- [ ] **Step 1: Write failing tests**

Assert a `task/started` frame with `taskType:'local_monitor'` projects to an SDK `task_started` with the monitor discriminant, and `normalizeTaskType('local_monitor') === 'monitor'`.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/vocabulary/live-frame.test.ts shared/tasks.test.ts`
Expected: FAIL.

- [ ] **Step 3: Extend the union + alias + projection**

Add `'local_monitor'` to the vocabulary union, the adapter projection, and `TASK_TYPE_ALIASES`. The client TasksPanel/MonitorBar already recognize `'monitor'`.

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/vocabulary/live-frame.test.ts server/providers/native-host-frame-adapter.test.ts shared/tasks.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/vocabulary/live-frame.ts server/providers/native-host-frame-adapter.ts shared/tasks.ts server/providers/native/vocabulary/live-frame.test.ts server/providers/native-host-frame-adapter.test.ts shared/tasks.test.ts
git commit -m "feat(native): monitor task type through vocabulary and host fold"
```

### Task 9: Monitor tool + event stream

**Files:**
- Create: `server/providers/native/tools/monitor.ts`, `server/providers/native/tools/monitor.test.ts`
- Modify: `server/providers/native/native-session.ts` (register; Monitor task records)
- Modify: `server/providers/native/task-manager.ts` (accept a monitor task type if needed)

**Interfaces:**
- Consumes: the injection sink (Task 7), a shell-spawn port (reuse `tools/shell.ts` resolution), `NativeTaskManager`.
- Produces: `createMonitorTool(deps: { inject: (n: TaskNotificationFacts) => void; spawn: …; tasks: NativeTaskManager }): ToolDef` — name `Monitor`, schema `{ description, timeout_ms, command?, ws? }` (command XOR ws).
- Requires: `NativeTaskMetadata.taskType` (task-manager.ts:8) widened to `'shell' | 'subagent' | 'monitor'`; the detach/started emission maps `'monitor' → 'local_monitor'` (task-manager.ts:226 area), matching Task 8's vocabulary union.

- [ ] **Step 1: Write the failing test**

`monitor.test.ts`: a command emitting three stdout lines produces three batched events injected as task-notification facts with `events` payloads (not three separate turns); process exit ends the watch; `timeout_ms` kills the process and injects an expiry notification; command+ws together is a `ToolInputError`. Use a stub spawn port (no real subprocess in unit tests).

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/tools/monitor.test.ts`
Expected: FAIL — tool not found.

- [ ] **Step 3: Implement the tool**

Line-buffer the shell stdout (split on `\n`, flush per line, batch within a ~200ms window before inject). WS mode: each text frame is an event. Register the monitor as a background task (taskType monitor) so TaskStop stops it and TasksPanel shows it. On exit/timeout, settle the task + inject a status notification. Guidance carries the CLI's Monitor usage contract (one notification per occurrence, filter at the source, coverage of failure signatures).

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/tools/monitor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/tools/monitor.ts server/providers/native/tools/monitor.test.ts server/providers/native/native-session.ts server/providers/native/task-manager.ts
git commit -m "feat(native): Monitor tool with batched line/event stream"
```

### Task 10: Mid-turn injection delivery + expiry/re-arm

**Files:**
- Modify: `server/providers/native/loop.ts` (round-boundary injection drain)
- Modify: `server/providers/native/native-session.ts` (drain wiring)
- Test: `server/providers/native/e2e-monitor.test.ts`

**Interfaces:**
- Consumes: the `PendingInjection` queue (Task 7), `drainSupplement` pattern (`loop.ts:113-119`).
- Produces: `drainInjection?: () => Promise<Array<{ uuid: string; text: string }>>` loop dep; the loop appends injected user messages at round boundaries mid-turn.

- [ ] **Step 1: Write the failing e2e test**

`e2e-monitor.test.ts`: start a long multi-round turn; a Monitor event arriving mid-turn is injected into the NEXT round's request messages (before the turn settles), not deferred to idle. A hook-rewake wake arriving mid-turn still waits for idle (regression). User input queued mid-turn still takes priority over pending injections at the next idle window. Monitor expiry injects a notification and the task settles; re-arming (a second Monitor call) works.

- [ ] **Step 2: Run to verify fails**

Run: `npx vitest run server/providers/native/e2e-monitor.test.ts`
Expected: FAIL — mid-turn event deferred to idle.

- [ ] **Step 3: Add the round-boundary drain**

Add a `drainInjection` loop dep called at the top of each round (sibling to `drainSupplement`). It pulls ONLY task-notification/Monitor injections (hook-rewakes stay idle-only), persists each as a durable user message, emits the user injection frame, and appends to history before the next request. The session wires it to the queue. Keep the idle wake branch for hook-rewakes and for injections that arrive while idle.

- [ ] **Step 4: Run to verify passes**

Run: `npx vitest run server/providers/native/e2e-monitor.test.ts server/providers/native/hooks/rewake.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/loop.ts server/providers/native/native-session.ts server/providers/native/e2e-monitor.test.ts
git commit -m "feat(native): mid-turn round-boundary delivery for Monitor/task notifications"
```

---

## Cross-cutting

### Task 11: Pins, full-suite verification, decision record

**Files:**
- Modify: `server/providers/native/vocabulary/neutrality.test.ts`, `server/providers/native/host-free.test.ts` (allowlists if needed)
- Create: `.agents/notes/implemented/feature/2026-11-27-native-async-orchestration-parity.md`

- [ ] **Step 1: Run the structural pins**

Run: `npx vitest run server/providers/native/vocabulary/neutrality.test.ts server/providers/native/host-free.test.ts`
Expected: PASS. If a new core file trips a ban, fix the import (move SDK projection to the adapter) rather than widening the allowlist; only widen for a legitimate neutral sibling.

- [ ] **Step 2: Run the full native + host task suite**

Run: `npx vitest run server/providers/native server/tasklist-state.test.ts shared/task-list.test.ts shared/tasks.test.ts`
Expected: PASS.

- [ ] **Step 3: Typecheck both configs**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 4: Write the decision record**

Record: the content-classified injection choice (why no synthetic marker), the `PendingInjection` union (why hook-rewake keeps `stopHookActive:true`), the mid-turn drain (why Monitor needs it and hook-rewakes don't), the native tasklist seam, and what was knowingly left out (Workflow/Cron/SendMessage cluster; named-agent TaskStop addressing).

- [ ] **Step 5: Verify agent-notes structure + commit**

Run: `npm run verify:agent-notes`
Expected: PASS.

```bash
git add server/providers/native/vocabulary/neutrality.test.ts server/providers/native/host-free.test.ts .agents/notes/implemented/feature/2026-11-27-native-async-orchestration-parity.md
git commit -m "docs(native): async-orchestration parity decision record + pins"
```

---

## Out of scope (explicit)

- Workflow / Cron* / ScheduleWakeup / SendMessage / ListAgents — the larger orchestration cluster, deferred.
- Named-agent TaskStop addressing (`name` param) — needs the named-agent feature.
- Agent `isolation: worktree|remote`, `effort`, `model` enum parity beyond the existing override — separate concern.
- Withdrawing pending notifications on stop — deliberately CLI-parity (not withdrawn).