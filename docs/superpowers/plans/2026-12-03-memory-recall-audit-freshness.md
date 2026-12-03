# 记忆系统三项改进实现计划（预筛 / 审计 / 快照刷新）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) 或 superpowers:executing-plans，按任务逐条执行。步骤用 `- [ ]` 跟踪。

**Goal:** 把 [2026-12-03 报告](../../research/2026-12-03-native-memory-design-vs-dsh.md) §13 提的三条弱点落成可交付的三块改动：召回加一层确定性预筛；记忆可列出、可预览；`# Memory` 索引在写入后下一轮即刷新。三块彼此独立，可分别合并。

**Architecture:** 全部改动留在既有三层里——预筛是 native core 的纯逻辑（`memory.ts` 旁边新增 `memory-prefilter.ts`）；审计走 port（新增 `readStore`）→ `NativeSession` handle → `SessionManager` → 两条只读路由 → 设置面板；快照刷新是 `NativeSession` 的一个 turn-start 动作，复用 `readIndex`，不引入新的事件词、不改 `memory/recall` 帧形状。

**Tech Stack:** TypeScript、Node、Hono、React、vitest（server 测试跑 Node）、Testing Library。

**Relates:** `docs/research/2026-12-03-native-memory-design-vs-dsh.md` §13（弱点 1/2/3）、`docs/superpowers/specs/2026-11-28-native-auto-memory-design.md` §D2。

**实施顺序建议:** Task 3（快照刷新，最小且修正确性）→ Task 2（审计，用户可感知）→ Task 1（预筛，质量/成本）。文档按此顺序排列；编号保留与上一轮三点（1 预筛 / 2 审计 / 3 快照刷新）的对应，三块互不依赖。

## Global Constraints

- **不动事件词表**：不新增 v3 事件；`memory/recall` 帧字段不变（Task 1 的预筛统计只进日志）。
- **不新增写入面**：两条新路由都是 GET；API/UI 永不写记忆文件，写入仍只走模型的 Write/Edit。
- **读必须有界**：索引沿用 25000 B / 200 行；审计单文件上限 65536 B；任何读取都不得无界进 prompt 或响应。
- **小库零行为变化**：候选 ≤ 20 时预筛必须原样放行，aux selector 收到的候选集合与今天逐字节一致（有测试钉死）。
- **失败 posture 不变**：召回/刷新任何失败仍 fail-soft（warn + 跳过），不许把错误抛进用户 turn；审计是显式请求，允许 4xx/5xx。
- **neutral core 约束**：`server/providers/native/vocabulary/neutrality.test.ts`、`host-free.test.ts` 保持绿；core 不 import fs / Hono / SDK。
- **路径安全**：审计接口只接受 `source ∈ {own, claude}` + 单层 `filename`（含 `/`、`\`、`..`、绝对路径、NUL 一律 400）；读取前 realpath 必须仍在对应根内。
- 验证命令：`npm run typecheck`（两个 tsconfig）、`npx vitest run <path>`、`npm run lint`。

## Review Focus

- 写完 `MEMORY.md` 后**下一轮**（不是下一会话）`# Memory` 就更新，且索引没变时不产生无谓的系统前缀变化。
- 设置面板能看见 own 与 claude 两个来源的文件、大小、类型、时间；点开能看到正文；claude 来源明确标只读。
- 预筛在大库（>20）下把 aux 输入压到 ≤20，且精确词命中的文件必然入选；小库行为逐字节不变。
- 三条路径都打不到根外：`../`、绝对路径、根内 symlink 指向根外、大小写别名（win32）。
- 不新增任何持久化键、不新增事件、不在 UI 里提供删除/编辑记忆的入口。

---

### Task 3: `# Memory` 索引快照随写入刷新

**目标:** 模型在本会话写/改 `MEMORY.md`（或 dream 在后台改）后，**下一个主用户 turn** 的 `# Memory` 节反映新索引；索引未变时保持原对象，避免无意义的系统前缀抖动。

**Files:**
- Modify: `server/providers/native/native-session.ts`（新增 `refreshAutoMemorySnapshot()`，在 `runMemoryRecall` 顶部调用）
- Test: `server/providers/native/native-session.test.ts`
- Docs: `docs/superpowers/specs/2026-11-28-native-auto-memory-design.md` §D2；`.agents/notes/implemented/feature/2026-12-03-native-memory-index-refresh.md`

**Interfaces:**
- `private async refreshAutoMemorySnapshot(): Promise<void>`
  - 前置：`autoMemoryEnabled !== false` 且 `resolvedMemoryRoots` 已 settle。
  - 读 `ports.autoMemory.readIndex(roots.ownDir)`（已有、bounded、never throws）；与 `autoMemorySnapshot.index` 做**字节比较**。
  - 不同 → `this.autoMemorySnapshot = { ownDir, index }`；相同 → 保留原对象（不替换）。
  - 任何异常 → `log.warn`，保留旧快照，不抛。
- 调用点：`runMemoryRecall()` 最前面（在 `roots` 判空之后、`try` 之内），因此只在主用户 turn 发生，且早于本轮 `runTurn` 的 system overlay 渲染。

- [ ] **Step 1: 写失败测试**

```ts
it('surfaces a MEMORY.md write on the NEXT turn, not the next session', async () => {
  // 第一轮让模型 Write 一行索引；第二轮请求的 system 里必须出现新标题
  // 并保留旧行（若被替换则断言旧行消失）
})
it('keeps the # Memory section byte-identical across turns when the index is unchanged', async () => {
  // readIndex 返回相同文本：连续两轮 system overlay 的 # Memory 段逐字节相同（cache-safe）
})
```

- [ ] **Step 2: 实现 `refreshAutoMemorySnapshot` 并接线**

```ts
private async refreshAutoMemorySnapshot(): Promise<void> {
  if (this.memorySettings.autoMemoryEnabled === false) return
  const roots = this.resolvedMemoryRoots
  if (!roots) return
  try {
    const index = await this.opts.ports.autoMemory.readIndex(roots.ownDir)
    const prev = this.autoMemorySnapshot
    if (prev && prev.ownDir === roots.ownDir && prev.index === index) return
    this.autoMemorySnapshot = { ownDir: roots.ownDir, index }
  } catch (err) {
    log.warn(`[${this.opts.id}] memory index refresh failed:`, err)
  }
}
```

- [ ] **Step 3: 处理语义与注释**

- 更新 `autoMemorySnapshot` 字段注释与 `autoMemorySection()` 注释：不再是"content changes surface next session"，改为"下一主 turn"。
- spec §D2 的 "carrier/refresh" 段落同步改写为已实现形态（`# Memory` 快照 + 主 turn 头部字节比对刷新），并注明 cache trade；生命周期说明补一行 "memory 文件在会话内被写 → 下一轮刷新索引"。
- 决策记录 `.agents/notes/implemented/feature/2026-12-03-native-memory-index-refresh.md` 记录行为、代价与拒绝的替代方案。

- [ ] **Step 4: 成本与缓存说明（写进 plan 的验收，不写代码）**

每个主用户 turn 多一次 bounded 读（最坏 25 KB）。系统前缀只在字节确实变化时变一次，**接受一次 prompt-cache miss**（记忆写入是低频、用户可感知的学习动作）。拒绝的替代方案：把索引增量做成 supplement（噪音大、与 `# Memory` 双源）；每轮都重建对象（无意义抖动）。

- [ ] **Step 5: 跑测试**

```bash
npx vitest run server/providers/native/native-session.test.ts
```

**Acceptance:**
- 写索引后第 N+1 轮 `# Memory` 含新行；第 N 轮（写入当轮）不要求变。
- 索引不变时，连续两轮 system overlay 的 `# Memory` 段逐字节相同（测试断言，不要求对象 identity）。
- `readIndex` 返回 `null`（索引被删）→ 下一轮 `# Memory` 退化为只有纪律、无索引，不抛。
- 关闭记忆 → 不调用 `readIndex`（spy 断言 0 次）。

---

### Task 2: 记忆审计（列表 + 预览）

**目标:** 用户能在设置面板看到本会话记忆库的真实内容：`MEMORY.md` 索引行数/字节、每个主题文件的来源（本应用 / Claude Code 只读）、类型、大小、修改时间；点开看正文（≤64 KiB，超出标 truncated）。

**Files:**
- Modify: `server/providers/native/ports.ts`（`MemoryCandidate.bytes`、`readStore`、`readMemoryFile` 可选 limit）
- Modify: `server/providers/native-host-auto-memory.ts`（实现 `readStore`，limit 透传 `readBounded`，realpath 根内校验）
- Modify: `server/providers/native/native-session.ts`（handle 侧 `getMemoryStore` / `readMemoryFileAudit`）
- Modify: `server/providers/types.ts`（`ProviderSessionHandle` 两个可选方法）
- Modify: `server/session-manager.ts`（`getMemoryStore` / `readMemoryFile`）
- Modify: `server/routes/sessions.ts`（两条 GET）
- Add: `shared/memory-store.ts`（新增 wire 类型；现有 `SessionMemorySettings`（`shared/session-info.ts`）不动）
- Add: `src/components/settings/MemoryStoreList.tsx`
- Add: `src/components/settings/MemoryFileDialog.tsx`
- Modify: `src/components/SettingsPanel.tsx`（记忆区块末尾挂列表）
- Test: `server/providers/native-host-auto-memory.test.ts`、`server/providers/native/e2e-memory.test.ts`、`server/routes/sessions-memory.test.ts`、`src/components/settings/MemoryStoreList.test.tsx`

**Interfaces:**

```ts
// shared/memory-store.ts —— wire 与 port 共用这一份形状（server 侧 import type，不反向依赖）
export interface MemoryFileEntry {
  filename: string
  path: string
  source: 'own' | 'claude'
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: 'user' | 'feedback' | 'project' | 'reference' | null
}
export interface MemoryStoreIndex {
  path: string
  bytes: number
  lines: number
  truncated: boolean
  mtimeMs: number
}
export interface MemoryStoreSnapshot {
  ownDir: string
  claudeDir: string | null
  index: MemoryStoreIndex | null
  files: MemoryFileEntry[]
}
```

```ts
// server/providers/native/ports.ts（复用 shared 形状；readStore 的 roots 显式传两个根）
import type { MemoryStoreSnapshot } from '../../../shared/memory-store.js'
readStore(roots: { ownDir: string; claudeDir: string | null }): Promise<MemoryStoreSnapshot>
readMemoryFile(path: string, limit?: number): Promise<{ content: string; truncated: boolean }>
```

```ts
// ProviderSessionHandle（native 实现；claude 不实现 → available:false）
getMemoryStore?(): Promise<MemoryStoreSnapshot | null>
readMemoryFileAudit?(source: 'own' | 'claude', filename: string): Promise<{ content: string; truncated: boolean; bytes: number } | null>
```

**Wire（`shared/memory-store.ts`）:**

```ts
type MemoryStoreResponse =
  | { available: true; ownDir: string; claudeDir: string | null; index: MemoryStoreIndex | null; files: MemoryFileEntry[] }
  | { available: false; reason: 'dormant' | 'unsupported' }
```

- `GET /sessions/:id/memory` → `MemoryStoreResponse`；未知 id 404；session 无 live handle 或 provider 不实现 → `available:false`。
- `GET /sessions/:id/memory/file?source=own|claude&name=<filename>` → `{ source, name, content, truncated, bytes }`；参数不合法 400，文件不存在 404。

- [ ] **Step 1: 写失败测试（server）**

```ts
it('lists the index with line/byte stats and both roots', ...)
it('marks claude entries read-only and never exposes a write route', ...)
it('rejects ../, absolute names and separators with 400', ...)
it('rejects a symlink inside a root that resolves outside it', ...)
it('truncates reads above 64 KiB', ...)
it('returns available:false for a dormant session', ...)
```

- [ ] **Step 2: port 与 host 实现**

- `collectCandidates` 已有的 `stat` 顺手带出 `bytes`；`readStore` 复用它，再对 own/claude 各读一次索引（`readIndex` + `stat`），计算 `lines`（按 `\n` 计数）与 `truncated`（沿用索引预算判定）。
- `readMemoryFile(path, limit = MEMORY_MAX_BYTES)` 透传给 `readBounded`；新增 `assertInsideRoot(root, fileRealPath)`（win32 大小写折叠），根外 → 抛 `HttpError(400)`。
- 跳过符号链接或 realpath 落在根外的条目（列表与读取口径一致），并 `log.debug` 记录跳过原因。

- [ ] **Step 3: handle 解析文件名**

```ts
const NAME_RE = /^[^/\\\0]+\.md$/
// source → root；不合法 throw HttpError(400)；不存在 → null
```

- 只允许单层 `.md`；`join(root, filename)` 后交给 `readMemoryFile(path, 65536)` 做根内 realpath 校验。

- [ ] **Step 4: manager 与路由**

- `SessionManager.getMemoryStore(id)`：`this.require(id)`（未知 id 抛 404）→ 取 `session.handle.getMemoryStore?.()`；handle 不存在返回 `null`（dormant/unsupported），manager 不 import fs。
- `SessionManager.readMemoryFile(id, source, name)`：同样委托 handle。
- 路由挂在现有 `POST /sessions/:id/memory` 旁；GET 不触发 settings 镜像、不改任何状态。

- [ ] **Step 5: 客户端 UI**

- `MemoryStoreList`：`useEffect` 在挂载和 `tab === 'general'` 激活时 `api.get('/sessions/:id/memory')`；`available:false` 显示原因（dormant → "Resume this session to inspect memory"；unsupported → LockedFeatureNotice 风格）。
- 渲染：首行 `MEMORY.md — N lines · X B (truncated?)`；每行 `filename`、type badge、source badge（`This app` / `Claude Code`）、`size`、相对时间。
- 点击 → `MemoryFileDialog`：fetch `/memory/file`，正文用 `<pre>`（等宽、可复制、`max-height` 滚动），顶部显示 source/type/大小；`truncated` 显示"前 64 KiB"提示。
- 记忆关闭（`autoMemoryEnabled === false`）时列表仍可看（只读），但顶部注明 "Memory is off — existing files are still listed"。
- 变更后刷新：`changeMemory` resolve 后重新拉列表。

- [ ] **Step 6: 组件测试**

```tsx
it('renders the index summary and both source groups', ...)
it('opens a file and shows its content', ...)
it('shows the dormant reason instead of a list', ...)
```

- [ ] **Step 7: 运行**

```bash
npx vitest run server/providers/native-host-auto-memory.test.ts server/providers/native/e2e-memory.test.ts server/routes/sessions-memory.test.ts src/components/settings/MemoryStoreList.test.tsx
```

**Acceptance:**
- 设置面板看到 own + claude 的真实条目；索引行数/字节与磁盘一致。
- 预览内容与磁盘一致；>64 KiB 明确 truncated；不存在文件 404。
- 所有越界/别名/symlink 逃逸用例 400 或跳过，绝不读到根外。
- 不新增写路由；claude 来源无任何写入口。

---

### Task 1: 召回前的确定性预筛

**目标:** 候选超过 20 时，先用纯词法打分把候选压到 ≤20 再交给 aux selector；精确词命中的文件必然入选；小库完全不变；零词法命中时 fail-open（仍交给 aux），不制造新的召回盲区。

**Files:**
- Add: `server/providers/native/memory-prefilter.ts`
- Add: `server/providers/native/memory-prefilter.test.ts`
- Modify: `server/providers/native/ports.ts`（`MemoryCandidate.excerpt: string`）
- Modify: `server/providers/native-host-auto-memory.ts`（`collectCandidates` 从已读的 8 KiB head 里切 ≤1024 字符正文，不新增 I/O）
- Modify: `server/providers/native/native-session.ts`（`runMemoryRecall` 里 `excludeCandidates` 之后、`selectMemories` 之前调用）
- Test: `server/providers/native/memory.test.ts`、`e2e-memory.test.ts`

**Interfaces:**

```ts
export const PREFILTER_POOL = 20
export const PREFILTER_MAX_TERMS = 32

/** 纯函数：query → 候选排序。稳定、无 I/O、无随机。
 *  - ≤ PREFILTER_POOL：原样返回（顺序不变）
 *  - 否则：按 idf-weighted 词法分降序（同分按 filename 升序）取前 20；全 0 分 → 原样返回
 */
export function prefilterCandidates(query: string, candidates: MemoryCandidate[]): MemoryCandidate[]
```

**分词（`tokenizeMemoryQuery`，模块内私有）:**
- NFKC + lowercase。
- 拉丁/数字连续段：长度 ≥2 的词。
- CJK 连续段：长度 ≥2 时取**字符 bigram**；长度为 1 时取单字。
- 去重、截断到 32 个 term。

**打分:**
- 字段权重：`filename ×3`、`description ×2`、`excerpt ×1`；每 term 出现次数 cap 3。
- `idf = log(1 + N / df)`（N = 候选数，df = 含该 term 的候选数），无 df=0 项。
- `score = Σ idf(term) × weight × min(count, 3)`。

- [x] **Step 1: 写失败测试**（8 条，见 `memory-prefilter.test.ts`）

```ts
it('passes candidates through untouched at or below the pool size', ...)
it('keeps an exact CJK bigram match in the top pool', ...)
it('keeps an exact latin term match regardless of case', ...)
it('falls open to all candidates when no term matches', ...)
it('is deterministic: same input, same order', ...)
it('caps the aux selector input at PREFILTER_POOL', ...)
```

- [x] **Step 2: 实现预筛模块**

- 不引入依赖；不读 fs；不调用 aux。
- 空 query / 全空白 → 原样返回（不要因为分词为空把候选清零）。

- [x] **Step 3: 接线**（`native-session.ts` 在 `excludeCandidates` 后取 `pool`）

```ts
const eligible = excludeCandidates(candidates, this.recallState, this.opts.readState.readPaths())
const pool = prefilterCandidates(queryText, eligible)
if (eligible.length > PREFILTER_POOL) {
  log.debug(`[${this.opts.id}] recall prefilter kept ${pool.length}/${eligible.length}`)
}
const selected = await selectMemories({...}, queryText, pool, AbortSignal.timeout(RECALL_DEADLINE_MS))
```

- [x] **Step 4: 观测与调参**

- 日志字段固定为 `kept=N/M`，供后续统计；不改 `memory/recall` 帧。
- `PREFILTER_POOL = 20` 是先验常量；若线上出现"应召回未召回"，先看日志 `kept=0/M`（fail-open 路径）与 `M` 的分布，再决定是否提到 30，不引入新配置键。

- [x] **Step 5: e2e 保真**（新增 `recall lexical prefilter`，25 泛化 + `needle.md`）

- `e2e-memory.test.ts` 追加一条：造 25 个记忆文件，query 精确命中其中一个 → aux 请求体里只出现 ≤20 条且包含该文件；最终 supplement 含该文件内容。
- 既有 7 条 e2e 不改语义（小库路径）。

- [x] **Step 6: 运行**（`memory-prefilter` 8 passed；`memory.test` + e2e-memory 40 passed；`native-session` + e2e-memory 307 passed）

```bash
npx vitest run server/providers/native/memory-prefilter.test.ts server/providers/native/memory.test.ts server/providers/native/e2e-memory.test.ts
```

**Acceptance:**
- 候选 ≤20：aux 输入与改动前逐字节一致（快照断言）。
- 候选 60 + 精确词：输入 ≤20、命中文件在列、最终召回该文件。
- 零命中：输入仍是全部候选（fail-open），不静默丢召回。
- 结果与候选顺序无关（排序稳定）；同输入两次调用结果相同。

---

## 交付与回滚

- 三块各自独立 commit；Task 3 最小，可先合。
- 回滚：Task 1 删掉 `prefilterCandidates` 调用即回到今天的行为；Task 2 是纯新增只读面，删路由/组件即可；Task 3 删掉 `refreshAutoMemorySnapshot` 调用即回到"下一会话可见"。
- 不新增持久化字段、不改 meta shape、不迁移历史会话。

## Definition of Done

- [ ] `npm run typecheck` 双 tsconfig 通过；`npm run lint` 通过。
- [ ] 上述三组 vitest 全绿；`neutrality.test.ts` / `host-free.test.ts` 未改仍绿。
- [ ] 手工场景：native 会话让模型存一条偏好 → 下一轮 `# Memory` 出现该行；设置面板看到该文件并预览；造 25 个文件后日志出现 `kept=20/25`。
- [ ] spec §6/§10 与决策记录已同步，不再有"content changes surface next session"的过时表述。
