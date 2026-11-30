# 会话问答清单分页（Session Outline Paging）方案

- 状态：proposed（**定位已降级为备选**：2026-12-01 先取消了 1000 条 cap，`/outline` 改为全量整值；本方案只在实测体积超出预算时作为传输层降级启用；跳转（`2026-12-01-session-outline-jump-design.md`）已实现后，分页只剩「传输体积」这一层意义）
- 日期：2026-12-01
- 关联：`2026-11-30-session-outline-design.md`（已 implemented）；`2026-10-13-transcript-seq-refactor-design.md`；`docs/borrowable-from-deepseek-harness.md` §9

## 1. 背景

`Session Outline` 的第一版把「整段会话的人类问题」做成服务端 fold，客户端下拉直接消费一份**整值快照**。快照里 entries 被 `OUTLINE_MAX_ENTRIES = 1000` 截断为最新 1000 条，更老的进 `omittedCount`，UI 只显示「N earlier questions hidden」。

这个截断是**语义性丢失**：旧问题不是「客户端没加载」，而是服务端根本没返回，列表永远看不到，只能退回会话搜索。DSH 的做法是 projection baseline + cursor，客户端要更早历史时用 `loadOlder()` 一页一 Turn 向上翻；清单的完整性由 seq 游标承载，而不是由一个固定上限承载。

同时，第一版客户端为了「刚发的问题别消失」，曾把 outline 不认识的已加载行追加到列表末尾（`mergeOutlineRows` 第三段）。这批行没有 seq，无法自证位置，导致 `loadOlder` 翻到 cap 之外的旧问题时它们被排到**最新**一端。该分支已删除（commit `b402ab3e`）：**列表的排序权威只剩 outline，已加载行只按 uuid 给条目补 `id/index`**。本方案在此前提上把「覆盖范围」也从固定上限改成游标分页。

## 2. 目标

- 下拉能沿时间轴向上翻到底：滚到列表顶部时按需拉更早的一页，不再有「永久隐藏」的问题。
- 首屏负载变小：初始只拉最新一页（默认 200 条），下拉打开/滚动时才继续拉。
- 顺序不变量：任何时刻渲染出的 entries = 服务端 fold 的 entries 的一个**连续后缀**，且按 seq 升序。
- 不改变现有跳转语义：已加载条目滚动定位；未加载条目打开只读预览浮层（P2 已有）。
- 不引入 projection 注册表 / 新 WS 通道（§8.1 已否决）。

## 3. 非目标

- 不做跨会话聚合、FTS、侧栏预览。
- 不做「点击未加载条目直接 reanchor 到 transcript 对应位置」（P3，仍依赖 seq 锚点 + window 重排）。
- 不改 transcript 分页（`/messages?limit=200` + `loadOlder`）本身。

## 4. 架构

### 4.1 排序与覆盖的职责划分

| 职责 | 归属 |
|---|---|
| 一条人类消息 = 一个条目（含 steering 单独成条） | 服务端 fold（`applyOutlineRow`） |
| 条目的**顺序**与**身份** | `seq`（服务端 entries 数组顺序） |
| 覆盖范围（能看到多早） | 服务端**分页游标**（`before` seq） |
| 视口锚点（可滚动定位） | 客户端已加载窗口（uuid → item id/index） |
| 只看预览 | 客户端 `SessionSearchPreview` |

一句话：**outline 是清单的唯一数据源与排序权威，已加载行只是锚点。**

### 4.2 服务端

`GET /sessions/:id/outline?before=<seq>&limit=<n>`

- 无 `before`：返回**最新**一页。
- 有 `before`：返回 `seq < before` 的**上一页**（`before` 应取当前最老条目的 seq，排他）。
- `limit` 上限 500，默认 200（由服务端常量固定，客户端不传即可）。
- 响应：

```ts
interface SessionOutlinePage {
  generation: number
  /** 该页覆盖到的水位：最新一页为 headSeq-1；更早页为其 before-1 所在行 */
  asOfSeq: number
  /** 最后一条人类行的 seq，跨页一致（客户端 live 折入用） */
  ownerSeq: number | null
  /** 本页 entries，oldest → newest */
  entries: SessionOutlineEntry[]
  page: {
    /** entries[0].seq；空页为 null */
    firstSeq: number | null
    /** 是否还有更早的条目 */
    hasOlder: boolean
    /** 更早条目的数量（服务端已 fold 全量，可直接给） */
    olderCount: number
  }
}
```

语义要点：

- `asOfSeq` 对**最新页**才是 live 折入水位；更早页不参与 live 折入（客户端只在首屏采用最新页的 `asOfSeq`，拉更早页时只 prepend entries）。
- `ownerSeq` 每页都给同一个值（来自全量 fold），避免客户端合并多页时认错 owner。
- 分页边界按 **entry seq** 切，不按「条数偏移」切：中间被墓碑化的 human 行不产生条目，偏移会漂移。

实现：`SessionManager.getSessionOutline(id, { before?, limit? })` 仍然一次 fold 全量，但把结果按 `(generation, headSeq, tombstoneEpoch)` 记忆化为**完整的 entries 数组**，然后按 `before/seq` 切片返回。缓存内存上限设为 `OUTLINE_CACHE_ENTRIES = 5000`：超过时缓存只保留最新 5000 条（更早的页每次请求重 fold 一次全量；这是罕见的超长会话路径，用 CPU 换内存，行为不变——请求仍按 seq 取，只是缓存不命中）。

> 备选：缓存只存「最新 2000 条 + 更早的页按需 fold」。不做，因为它把「分页」和「缓存策略」耦合在一起，且折叠成本 O(n) 本来就可接受。

### 4.3 客户端 store

`ServerMirror.outline` 扩展为：

```ts
interface ClientOutlineState extends SessionOutlineSnapshot {
  /** 已加载的连续后缀，oldest → newest */
  entries: SessionOutlineEntry[]
  /** 是否还有更早（从最近一次页响应得到） */
  hasOlder: boolean
  /** 更早条目数量（用于「N earlier」提示与 a11y） */
  olderCount: number
  /** 是否有一页在途（防重复请求、UI loading） */
  loadingOlder: boolean
}
```

动作：

- `OUTLINE_SNAPSHOT`：整值替换（首屏 / attach refetch），沿用现有 generation 守卫、墓碑过滤、水位单调守卫。
- `OUTLINE_OLDER_PAGE { generation, before, page }`：仅当 `generation` 匹配且 `before === entries[0]?.seq` 时接受；prepend（按 seq 去重），更新 `hasOlder/olderCount`，清 `loadingOlder`。拒绝乱序/重复页。
- `OUTLINE_OLDER_REQUESTED`：置 `loadingOlder = true`（失败时由 `OUTLINE_OLDER_FAILED` 清除，不弹错误条，只把「加载更早」变成可重试）。
- live fold、evict、generation 重置逻辑不变；`applyOutlineEvict` 现在作用于**所有已加载页**的 entries（同一数组，天然成立）。

同步器：`refetchOutline` 语义改为「拉最新页」。新增 `loadOlderOutline()`：读 `mirror.outline.entries[0].seq` 作为 `before`，带 `limit` 请求；run 失效/代际不符则丢弃。

### 4.4 UI

- `PinnedUserMessage` 列表顶部（原 `omittedCount` 提示位置）改为：
  - `hasOlder && !loadingOlder`：可点击行「加载更早的 N 个问题」（点击触发 `loadOlderOutline`，外层保持滚动位置——prepend 后按 `scrollTop += addedHeight` 补偿）；
  - `loadingOlder`：同位置显示 loading；
  - `loadOlder` 失败：行变成「加载失败，重试」。
- 首屏不再显示「N earlier questions hidden」——它已不是隐藏，而是「可加载」。
- 列表仍按 `oldest → newest` 渲染；虚拟化不做（1000 条 DOM 已验证可接受；分页后单页更小，但连续加载可能累积——若累积超过 2000 条再评估 `react-virtuoso` 或 cap+自动释放）。

### 4.5 与「A」规则的一致性

`mergeOutlineRows(outline, loaded)` 的输入变成「已加载的连续后缀」；规则不变：

- entry + uuid 匹配的 loaded 行 → 用 loaded 的 id/index；
- 只有 entry → 预览浮层；
- loaded 行 outline 不认识 → 不参与排序，也不显示（唯一例外：`outline == null` 的降级态整表回退 loaded）。

分页只是让「outline 不认识」的情况在正常态下几乎不再出现（翻旧页时旧条目已经在页里）。

## 5. 正确性与竞态

- **页顺序**：只接受 `before === entries[0].seq` 的响应；连续快速滚动触发的第二个请求在 `loadingOlder` 时直接短路，响应回来后若 `before` 不匹配则丢弃。这保证 entries 始终是连续后缀。
- **fold 等值**：任意页序列拼接后必须等于「一次全量 fold 去掉更早部分」——用 property test 覆盖（随机 human/assistant/墓碑序列，随机页大小，随机请求顺序）。
- **墓碑**：`ownerSeq` 跨页一致；evict 只删条目、不推进/回退 ownerSeq；跨页 evict 与 A 阶段的 `outlineEvicted` 过滤同时生效。
- **generation**：`/clear` 后所有页作废；`OUTLINE_SNAPSHOT` 的代际守卫已有，`OUTLINE_OLDER_PAGE` 增加同代际检查。
- **attach refetch**：每次 attach 只重拉最新页，已加载的更早页**丢弃**（避免旧代际/旧水位混入）；这是可接受的产品取舍（重连后回到「最新一页 + 需要时再向上拉」），也避免「合并两份不同水位」的复杂度。

## 6. 成本

- 首屏 JSON：200 × (~80 + ~120 字符) ≈ 40 KB（原 1000 条 ≈ 200 KB）。
- 服务端：每次请求一次 O(n) fold（记忆化命中时零 fold，只做切片）；超长会话命中缓存失败时按需重 fold。
- 客户端：prepend 是 O(page)，不触碰窗口/滚动不变量；下拉列表默认关闭时不加载更早页。

## 7. 测试计划

服务端（`server/session-outline.test.ts`）：

- 无 `before` 返回最新 N 条；`before = firstSeq` 返回上一页；边界（不足一页、恰好一页、空会话）。
- `ownerSeq/asOfSeq/hasOlder/olderCount` 跨页一致；墓碑在页边界不产生空条目。
- `before` 指向墓碑 seq（客户端拿不到，但防御性）：返回严格更早的条目。
- 缓存命中与失效（headSeq / tombstoneEpoch / generation）。
- 路由参数校验：非法 `before`（负数/非整数）→ 400。

客户端（`src/session-store/outline.test.ts` / `session-synchronizer.outline.test.ts`）：

- prepend 去重、乱序页丢弃、`before` 不匹配丢弃、`loadingOlder` 状态机。
- generation bump 清空所有页；attach refetch 回到最新页。
- property：随机页序列拼接 === 全量 fold 后缀。

UI（`PinnedUserMessage.test.tsx`）：

- `hasOlder` 显示可点击行并触发一次加载；`loadingOlder` 显示 loading；失败可重试；无更早时不显示。

## 8. 分期

| 阶段 | 内容 | 交付 |
|---|---|---|
| C1 | 服务端分页 + 客户端 store/同步器 + 单测 | 后端/数据层可用，UI 暂仍整页 |
| C2 | 下拉顶部「加载更早」+ 滚动保持 + UI 测试 | 用户可见的完整清单 |
| C3 | 打磨：olderCount 文案、键盘/a11y、超长列表虚拟化评估 | 收尾 |

## 9. 风险与取舍

- **重连丢页**：attach 只保留最新页；长会话重连后需重新向上拉。取舍理由：避免跨水位合并的复杂度，且下拉使用频率低于 transcript。
- **缓存内存**：超长会话的完整 entries 缓存上限 5000；命中失败退化为每次 fold。需要在实现时确认最坏延迟（10 万行 fold 的实测）。
- **列表 DOM 累积**：连续向上拉可能超过 2000 行；C3 评估虚拟化或「自动释放最早页」（释放时按 `before` 重新拉即可，语义无损）。
- **首屏缩到 200**：极少数「只想一眼看最近 300 条问题」的用户会多点一次。可把初始页 size 配到 300（页大小常量，单一来源）。

## 10. 待确认

1. 页大小：200 还是 300？
2. attach 后是否保留已加载的更早页（当前决策：不保留，回最新页）。
3. 「加载更早」是点击式还是滚到顶部自动触发（当前决策：点击式 + `loadingOlder`，避免误触发请求风暴）。
4. `olderCount` 是否需要精确值（精确值要求 fold 全量，已满足；若未来改增量 fold 则退化为 `hasOlder: boolean`）。
