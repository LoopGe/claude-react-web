# 会话问答清单跳转（Session Outline Jump）方案

- 状态：implemented（J-a `ce48b76f`、J-b `6e439576`、J-c `4031f313`）
- 日期：2026-12-01
- 关联：`2026-11-30-session-outline-design.md`（已 implemented）；`2026-12-01-session-outline-paging-design.md`（备选，暂不启用）；`2026-10-13-transcript-seq-refactor-design.md`
- 对照实现：DSH `turnOutline` + `loadThrough(seq)`（见 `packages/client/ui-chat/README.zh.md:238`）

## 1. 背景

`/outline` 已于 2026-12-01 改成**全量整值**：下拉一开始就知道整段会话的每一个人类问题，包括 80 字符的问题预览与 120 字符的回复预览。这解决了「必须先加载历史才看得全」的问题，但没有解决**看得到却去不了**：

- 已加载条目：点击滚动定位（`pinnedMessageRows[i].loaded` → `onJumpTo(id)` → `scrollNavRef.to(index)`）。
- 未加载条目：只能打开只读的 `SessionSearchPreview` 浮层 —— 看到的是 41 条消息的孤岛，不能回到真正的 transcript，也不能继续对话上下文。

DSH 在这一点上没有第二套 UI：点击 rail 里任何未加载刻度都是 `loadThrough(seq)` —— 反复向后翻页直到目标 seq 进入已加载窗口，然后落行。本方案把这条链在 CRW 里补齐，使下拉的**第一个动作**统一为「跳过去」。

## 2. 目标

- 点击任意未加载的历史问题 → transcript 真正滚到那一轮，上下文连续、可继续读、可继续操作。
- 跳转期间有明确进度（已加载多少条），可取消、可被新跳转取代。
- 顺序/身份仍然只有一个权威：outline 的 `seq`；已加载行只补 `id/index/seq`。
- 零服务端改动（现有 `/messages` 分页足以支撑）。
- 不破坏 seq 窗口的唯一不变量：**窗口永远是单一连续 seq 区间**。

## 3. 非目标

- 不做「以目标 seq 为中心的一页替掉当前窗口」（见 §4.2 的取舍）。
- 不做跨会话、FTS、composer ↑ 历史。
- 不做 projection 通道 / 持久 projection cache（此前已否决）。
- 不改 outline 的分页方案（C 方案仍是体积超预算时的备选）。
- 不做跳转后的高亮闪烁动效（可选打磨，P3）。

## 4. 架构

### 4.1 缺口的真实位置

| 层 | 现状 | 结论 |
|---|---|---|
| 索引（完整、带 seq） | `/outline` 全量整值 + live 行 fold | ✅ 已有 |
| 服务端 seq 寻址 | `GET /messages?before=&limit=`（clamp 1..1000）、`?around=&generation=`、`?aroundUuid=`、「`getTranscriptWindowAround`」 | ✅ 已有（`?around` 被搜索预览使用） |
| 客户端 seq 索引 | `mirror.window.window` 是 `Map<seq, msg>`，`seqsForUuids()` 已在做 uuid→seq 反查 | ⚠️ 未暴露成 selector |
| 客户端「加载到 seq」 | `loadOlder()` 只拉一页、`gapTarget` 只补洞，都没有「到目标为止」的语义 | ❌ 缺 |
| 下拉未加载项动作 | 打开预览浮层 | ❌ 缺跳转 |

所以这是一个**客户端补齐**任务，服务端一行不用动。

### 4.2 跳转 = 向后翻页（loadThrough），而不是换窗口

两种实现路径：

- **J1 向后翻页**：从当前窗口前缘按 `before=oldestSeq` 反复取页，直到 `oldestSeq <= targetSeq`。复用现有的 `pageLoaded('head')` / `prependMessages`，窗口始终连续，没有新的 reducer 算子。代价是请求数 = 距离 / 页大小。
- **J2 换窗口**：用 `?around=<seq>` 取一片中心页，用它**替换**当前窗口。一次请求，但窗口不属于同一个连续区间；要么让 `WindowState` 支持多区间（打破全部连续性判定、`pending` 单一 hole、`hasOlder` 语义），要么做「视图整体重置」——那要把 `items` 清空并重建，同时清掉所有由 `items` 派生的索引（`toolResults`、`activeSubagents`、`activeWorkflows`、`activeSkills`、任务映射、front-trim 记账），相当于手写一个局部 `/clear`。风险远大于收益。

**决策：J1。** 与 DSH 一致（它也是逐页 `loadThrough`），并且把风险全部压在「请求数」这一个可测量的维度上：

- **页大小不是决策，沿用现有的 200**（`/messages` 的默认页、`loadOlder` 与 gap-fill 都是 200），不引入新常量。DSH 同样把页预算定在 Host 侧规则里，前端不选。
- 本地回环下每页 5–20 ms，2k 条消息的会话跳到底约 10 次请求（<200 ms）；10k 条约 50 次（<1 s）。
- **没有「太远」上限**（DSH parity：唯一停止条件是历史耗尽 `hasOlder === false`）。只留一个纯防御的硬上限 `MAX_JUMP_PAGES = 500`（≈100k 条消息），正常会话永不触发，作用是防止「零进展守卫」之外的意外活锁。

### 4.3 分层改动

| 层 | 文件 | 改动 |
|---|---|---|
| seq 反查 | `src/session-store/store.ts`（selector） | 新增 `seqForUuid(sessionId, uuid): number \| null`，只查 `window.window`（`pending` 里的帧还没进 `items`，不算已加载） |
| 合并 | `src/utils/outline-merge.ts` | `LoadedUserRow` 增加 `seq?: number`；排序仍由 outline 决定，loaded 行仅补 `id/index`；`loaded` 改由「uuid 命中 **且** seq 落在窗口内」判定（语义更硬） |
| 跳转驱动 | `src/session-sync/session-synchronizer.ts` | 新增 `loadThroughSeq(seq): Promise<'loaded' \| 'not-found' \| 'exhausted-guard' \| 'generation-changed'>`；进度写入 `paging.jump` |
| 快照 | `src/session-sync/session-synchronizer.ts`（`TranscriptPagingSnapshot`） | 加 `jump: { targetSeq: number; uuid: string; fromSeq: number; done: boolean } \| null`；`setPaging` 的逐字段相等判定必须把它算进去，否则进度更新不会通知订阅者 |
| UI | `Chat.tsx` / `PinnedUserMessage*.tsx` | 未加载行点击 → `loadThroughSeq`；跳转中行内 spinner + footer 进度；成功后 `scrollNavRef.to(index)` |
| 预览 | `Chat.tsx` | 预览降级为未加载行右侧的图标按钮（劣化路径） |

## 5. 接口与时序

### 5.1 `seqForUuid`

```ts
// store.ts — O(window size) 扫描，只在渲染路径按需调用并 memo
seqForUuid(sessionId: string, uuid: string): number | null
```

窗口与 `items` 由不变量保持锁步（`prependMessages` / `evictMessages` / `trimFront` 三处同时维护），所以「`items` 里有的行，uuid 必在 `window.window` 里」成立；不在窗口里的行按未加载处理。`pending` 里的帧不进 `items`，不参与判定。

### 5.2 `loadThroughSeq`

```ts
type JumpResult = 'loaded' | 'not-found' | 'exhausted-guard' | 'generation-changed'

async loadThroughSeq(targetSeq: number): Promise<JumpResult>
```

伪代码：

```
snap = store.getSnapshot()
if (snap.oldestSeq == null) { await refetchTail(); snap = store.getSnapshot() }
if (snap.oldestSeq != null && targetSeq >= snap.oldestSeq) return 'loaded'   // 已在窗口内
pages = 0
while (true) {
  if (++pages > MAX_JUMP_PAGES) return 'exhausted-guard'   // 防御上限，非产品限制
  const before = store.getSnapshot().oldestSeq
  if (before == null) return 'not-found'
  page = await fetchValidatedPage(run, `?before=${before}&limit=200`)   // 与 loadOlder / tail 同一页大小
  if (page == null) return 'generation-changed'                        // 会话切换/clear
  if (page.generation !== store.getSnapshot().generation) return 'generation-changed'   // snapshot().generation 就是窗口代际
  dispatch WINDOW_PAGE { at:'head', ... }
  const after = store.getSnapshot()
  if (after.oldestSeq !== null && after.oldestSeq <= targetSeq) return 'loaded'
  if (!after.hasOlder) return 'not-found'        // 目标 seq 已被墓碑/不存在
  if (after.oldestSeq === before) return 'not-found'   // 零进展守卫，防死循环
}
```

要点：

- **零进展守卫**是必需的：`pageLoaded('head')` 遇到墓碑时会跳过不可见的 seq，也可能整页被代际守卫忽略，没有这道守卫会静默死循环。
- **进度**：每轮把 `after.oldestSeq` 与 `targetSeq` / 原始窗口前缘写进 `paging.jump`，UI 据此渲染「已加载 N 条 / 还差 M 条」。
- **取消/取代**：`paging.jump` 带 `requestId`；新跳转先 `++requestId`，旧循环在下一个 `await` 边界发现 id 变了就退出返回 `'generation-changed'`（不弹任何提示）。会话 `/clear`、切换到别的会话走 `fetchValidatedPage` 的 run 校验同样中止。
- **与 `loadOlder()` 的关系**：不合并。`loadOlder` 是滚动触发的一次一页，`loadThroughSeq` 是点击触发的「到目标为止」；两者的 `olderInFlight` 互斥必须成立，否则同一次翻页会被两个循环重复取页。实现上复用同一个 in-flight 锁与 `paging.loadingOlder`，`jump` 期间 `OlderHistoryFloat` 显示 jump 文案而不是通用「loading」。

### 5.3 落行

跳转成功后目标行必然出现在 `userMessages`（uuid 已加载），但 `index` 是数据数组下标，可能在翻页过程中变化。因此不在 promise 回调里直接 `to(index)`，而是：

1. `Chat` 置 `pendingJumpUuid`；
2. `useEffect([userMessages, pendingJumpUuid])` 里找到该行后 `scrollNavRef.current.to(msg.index)`，`requestAnimationFrame` 再确认一次（虚拟列表首帧的估算高度会导致一次偏移），成功后清空 `pendingJumpUuid` 并关闭下拉。

## 6. 边界

| 场景 | 行为 |
|---|---|
| 目标 seq 已在窗口内（uuid 命中） | 直接滚过去，不发请求（保留现有行为） |
| 目标行 uuid 为 null（legacy / 幻影行） | 不跳转，保持现有 `disabled` + 「Load the transcript to jump」，但预览按钮可用 |
| 目标 seq 被墓碑 | 翻页会跳过它并最终 `hasOlder === false` → `not-found`：下拉显示「This question is no longer in the transcript」，并回退到预览 |
| 翻页途中 outline 换代（`/clear`） | `fetchValidatedPage` 返回 null 或 generation 不匹配 → `generation-changed`；同步器已在 attach/换代时重拉 outline，用户重试即可 |
| 会话处于 `degraded`（reconcile 失败） | 跳转禁用（只读快照不可换窗），预览可用，提示「Read-only recovery snapshot」 |
| 跳转期间用户发送新消息 | 允许；live 帧照常 append，翻页循环读取最新 `oldestSeq`，不冲突 |
| 跳转期间用户手动滚动到顶 | `loadOlder` 与 jump 共享 in-flight 锁：`loadOlder` 直接返回 0，不双拉 |
| 历史耗尽仍未到达（目标 seq 墓碑/被裁） | `not-found`：提示「This question is no longer in the transcript」，回退预览 |
| 防御上限（>100k 条） | `exhausted-guard`：不改变窗口，退回预览（正常会话不可达） |

## 7. UI

`PinnedUserMessage` 行内三态：

- `loaded`：整行可点 → 滚动定位（现状）。
- `unloaded`（有 uuid）：整行可点 → **跳转**；右侧 `eye` 图标 → 预览浮层；跳转中该行右侧换成 spinner，footer 显示「Loading 1,200 earlier messages…」。
- `unavailable`（无 uuid / degraded / `not-found`）：整行禁用，`eye` 仍可用。

下拉在跳转成功后关闭；失败不关闭，footer 变成一行错误 + 「Preview instead」按钮。`SessionSearchPreview` 组件不改，`ariaLabel` 仍是 `Question preview`。

样式沿用现有主题变量：spinner 用 `var(--text-dim)`，footer 文案用 `.pinned-user-message__note` 的既有色阶；新增类必须同时在 `:root` 与 `[data-theme="light"]` 定义。

## 8. 测试计划

- **store**：`seqForUuid` 命中窗口行 / 未命中 / 窗口替换后旧 uuid 返回 null（`outline.test.ts` 旁新增用例）。
- **merge**：loaded 判定改为「uuid + seq 在窗口内」后，`outline-merge.test.ts` 既有 6 个用例不变；新增「uuid 命中但 seq 不在窗口 → unloaded」与「seq 单调性」。
- **synchronizer**：假 fetch 构造 4 段页，断言 `loadThroughSeq` 请求序列（`before` 递减至目标）、提前命中不再请求、`hasOlder=false` → `not-found`、零进展 → `not-found`、换代 → `generation-changed`、防御上限 → `exhausted-guard`、新请求取代旧请求时旧循环不再 dispatch。
- **组件**：`PinnedUserMessage.test.tsx` 未加载行点击回调为 `onJump`（而非 `onPreview`）；`loading` 行显示 spinner；degraded 行禁用。
- **回归**：`Chat` 的 `pinnedMessageRows` memo 依赖新增 `seq` 后不得每帧新对象（`outline-merge` 返回稳定引用，沿用现有 memo 策略）。
- **手工**：1000+ 问题的会话跳到最旧一条；跳到中途后继续发消息；跳转中按顶部滚动；`/clear` 后下拉重试。

## 9. 分期

- **J-a**：`seqForUuid` selector + `outline-merge` loaded 判定/seq 补齐（无行为变化，纯地基）。
- **J-b**：`SessionSynchronizer.loadThroughSeq` + `paging.jump` 进度 + in-flight 锁复用（可用单测验证，UI 仍走预览）。
- **J-c**：`Chat`/`PinnedUserMessage` 接跳转 + 落行 effect + 预览降级为图标按钮。
- **J-d**：文档（本 spec 状态、CLAUDE.md 的 outline 段补一句「unloaded → loadThrough」，C 方案注明「若 J 完成，分页的意义只剩传输体积」）。

## 10. 已定默认值（对齐 DSH）

1. **页大小**：沿用 200，不新增常量。DSH 的 50 条 / ≥2 turn / 500 上限与 `loadThrough` 的 200 最低值同样是 Host 规则，不是前端选项。
2. **没有「太远」上限**：停止条件只有「目标进入窗口」与「历史耗尽」；`MAX_JUMP_PAGES = 500` 仅作死循环防御。
3. **窗口增益保留**：跳转不反向裁剪，用户可继续向上 `loadOlder`。
4. **预览留成行内 `eye` 图标**：degraded / `not-found` 情况下它是唯一能看到那轮内容的路径；主点击一律是跳转（DSH 只有一个动作，但 DSH 没有 degraded 只读快照这个状态）。

## 11. 实现记录

- **落盘位置**：`SessionStore.seqForUuid` + `useSessionSeqForUuid`（J-a）；`SessionSynchronizer.loadThroughSeq`、`TranscriptJumpProgress`、`TranscriptPagingSnapshot.jump`（J-b）；`Chat.handleOutlineJump` + 落行 effect、`PinnedUserMessage` 行内 spinner/进度/失败行与 `eye` 次动作（J-c）。
- **实测的边界**：`loadThroughSeq` 的「已在窗口内」判定必须同时看 `oldestSeq` 与 `newestSeq`（只看下界会把窗口上方的 seq 误判为已加载）；`page.generation !== window.generation` 必须显式中止，否则 `pageLoaded` 静默丢弃该页、循环会空转到零进展守卫。
- **未做（刻意）**：跳转成功后不反向裁剪窗口（用户可继续向上 `loadOlder`）；不做跳转高亮动效；不做「目标上方多取一页」——目标本身是人类消息，所在页天然带来最多 199 条前文。
