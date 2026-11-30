# 会话问答清单（Session Outline）设计：服务端权威的用户问题 + 回复预览索引

- 状态：implemented
- 修订：2026-12-01 取消尾部截断（见 §11），`/outline` 现为全量整值；原 `OUTLINE_MAX_ENTRIES = 1000` 仅作为历史决策保留在正文中
- 日期：2026-11-30
- 关联：`docs/borrowable-from-deepseek-harness.md` §9；`2026-10-13-transcript-seq-refactor-design.md`；`2026-11-09-session-search-dialog-design.md`

## 1. 背景

pinned header 的「Show all questions」下拉，成员集来自**客户端已加载窗口**：

1. `MessageList` 扫 `renderableItems`，用 `isHumanUserMessage` 过滤出人打字的消息
   （`src/components/MessageList.tsx:1186-1199`）；
2. 抬给 `Chat` 的 `userMessages: { id, text, index }[]`（`src/components/Chat.tsx:597-601`）；
3. `MessageList` 的 `renderableItems` 只覆盖**已加载的 seq 窗口**。

而恢复路径本身已经服务端化：subscribe 后 `attached` 给出 `{ generation, headSeq }`，
历史走 REST `/messages?limit=200` 的尾页，更早的靠 `loadOlder` 一页页向前翻
（`server/frame-bridge.ts:741-758` 的注释明确写了 replay 已退役）。默认尾页 200 条
（`src/session-sync/session-synchronizer.ts:297`），长会话里早期问题就根本不在窗口里，
下拉菜单显示的是一份**残缺清单**，且残缺程度随会话长度变化。

同时，当前下拉每项存的是**完整正文**（`extractUserText` 的全文），靠 CSS ellipsis 截断，
`title` 还带全量文本——长 prompt 列表的成本落在 React state 和 DOM 上。

DSH 的解法（本地 `~/Codes/deepseek-harness`）是把这件事做成服务端投影：
`packages/session/session-turn-outline` 注册 `turnOutline` 单元，对整条日志 fold 出每一轮的
`{ turn, seq, prompt 预览（50 字符）, response 预览（120 字符） }`；`follow()` 首帧
= header + tail page + cursor + **完整 projection baseline**，所以清单在一条历史都没加载时
就是全的；未加载条目靠 `seq` 锚点用 `loadThrough(seq)` 翻页到达；预览是有界值，
条目身份由 `turn + seq` 承载，预览坏了也不丢条目。

本设计把这条思路搬到 CRW 的 seq 体系上。区别：CRW 没有 `turnOutline` 那种全局投影注册表，
也不打算加（见 §8.1），只做一个**单用途的、按需计算的服务端索引**。

另外，DSH 的 rail 每一项是「问题 + 回复」两行，原因是只有问题行的清单在长会话里辨识度很低
（同一句话换个说法就问过三次时，光看问题分不出哪次是你要找的）。本次把 `response` 预览
一起做掉：数据来源同样是整条日志的 fold，成本约等于多一个字段。

## 2. 目标

- 会话内**所有**人类用户消息的清单可用，包含尚未加载到客户端的部分；冷启动、
  重连、长会话都不再残缺。
- 清单的完整性由 `seq` 承载，文本只是有界预览：单条超长 prompt / 回复不会导致条目缺失、
  也不会把全文塞进列表 DOM。
- 每个条目带**该问题的回复预览**（该 span 内最后一条含文本的 assistant 消息，120 字符），
  让清单从「问题索引」变成可扫读的「问答索引」。
- 清单在 transcript 尾页回来之前就能渲染（首帧可用，不阻塞 UI）。
- 已加载条目点击仍滚到原消息；未加载条目点击有明确的、低风险的查看路径（§4.6）。
- 不新增 WS 帧、不破坏旧客户端：清单走 REST，旧客户端继续用现有窗口派生。

## 3. 非目标

- 不做通用 projection 注册表 / projection cache（DSH 的 `sessionProjections` +
  持久化 checkpoint）。理由见 §8.1；需要时以单用途缓存另立 spec。
- 不改 transcript 的加载与滚动协议：不新增 replay 帧、不改 `attached` 形状、
  不改 `loadOlder`。
- 不做「跳到未加载轮次并替换 transcript 窗口」（`WINDOW_JUMP`）。它是独立且更高风险
  的窗口手术，见 §7 的 P3。
- 不做回复的全文、摘要或多段合并：`response` 只是与 prompt 同构的**有界预览**（§4.1），
  不追求信息完整，也不做 LLM 摘要。
- 不做跨会话聚合、不做侧栏列表行预览、不做 FTS。
- 不改 composer 的 ↑ 历史：那是 localStorage 里的输入历史（`src/state/inputHistoryStore`），
  与 transcript 无关。

## 4. 设计

### 4.1 数据形状（`shared/session-outline.ts`，新文件）

```ts
/** 会话里一条人类用户消息的索引项，附带该轮回复的有界预览。 */
export interface SessionOutlineEntry {
  /** 该消息的 transcript seq —— 唯一的加载锚点 */
  seq: number
  /** 消息 uuid；合成/无 uuid 的帧为 null（仅影响预览跳转能力） */
  uuid: string | null
  /** 有界预览：空白折叠、attachment handle 剥离、≤ OUTLINE_PREVIEW_LIMIT */
  preview: string
  /** preview 是否被截断（UI 用它决定省略号/提示） */
  truncated: boolean
  /** 该条目所属 span 内最后一条含文本的 assistant 消息的预览；
   *  该 span 还没有 assistant 文本时是 '' */
  response: string
  /** response 是否被截断 */
  responseTruncated: boolean
}

/** 一次订阅/重连时的清单快照。 */
export interface SessionOutlineSnapshot {
  generation: number
  /** 分配水位：快照覆盖 seq ≤ asOfSeq 的全部条目（= headSeq - 1，可能落在墓碑上） */
  asOfSeq: number
  /** 归属游标：≤ asOfSeq 的**最后一条人类用户行**的 seq，即使它已被墓碑化。
   *  客户端 tail 追加靠它把 assistant 文本归到正确的条目；缺省（空清单）为 null。 */
  ownerSeq: number | null
  /** 升序，最多 OUTLINE_MAX_ENTRIES 条（取最新） */
  entries: SessionOutlineEntry[]
  /** 全量人类用户消息数（含被省略的旧条目） */
  totalCount: number
  /** 因 OUTLINE_MAX_ENTRIES 未返回的旧条目数 */
  omittedCount: number
}

/** fold 的工作/发布状态。 */
export interface SessionOutlineState {
  entries: SessionOutlineEntry[]
  /** 已见过的最后一条人类用户行的 seq（含墓碑行），用于 response 归属 */
  ownerSeq: number | null
}

/** 服务端 fold 与客户端 live-row 共用的行级 fold。
 *  **唯一的实现**：服务端全量 fold 时直接对工作 state 就地 apply（O(n)，
 *  不能每行返回新数组，否则 2000 行是 O(n²)）；客户端发布态不可变，
 *  调用前先浅拷贝 entries（以及将要点写的那个 entry）再就地 apply，最后发布新引用。
 *  - 人类用户消息行（含已墓碑的）→ state.ownerSeq = row.seq；
 *    仅当该行未墓碑时才 push 条目（preview 来自 userMessagePreview）
 *  - 根级（parent_tool_use_id == null）含文本的 assistant 行 → 只在
 *    「存在 seq === state.ownerSeq 的条目」时替换它的 response（替换，不是拼接）；
 *    owner 条目被墓碑/裁掉则忽略，绝不兜底到更早的条目
 *  - 其余行 → 不动
 *  返回 true 表示本次调用改变了 state。 */
export function applyOutlineRow(
  state: SessionOutlineState,
  row: { seq: number; uuid: string | null; msg: unknown; evicted?: boolean },
): boolean
```

**可变性契约**：`applyOutlineRow` 就地修改 `state`（可能改 `ownerSeq`、可能 push 新条目、
可能替换末尾条目的 response 字段）。两侧都必须遵守：服务端持有私有工作 state；
客户端在 reducer 里先拷贝。这条契约定死在文件头注释里，并有一条测试直接断言
「调用前传入的对象会被改」——它存在的意义就是防止有人误按不可变语义调用、
又悄悄多出一份实现。

**为什么 response 归属要带 `ownerSeq` 而不能只看 entries**：refusal-fallback 会撤回
一条人类用户消息（墓碑化）。如果只看可见 entries，「最后一条 seq 更小的条目」会把
这条消息后面的 assistant 文本错误地算到**上一个问题**的回复上，覆盖掉它本来正确的预览。
`ownerSeq` 记录的是「最后一条人类行」而不是「最后一个可见条目」，被撤回的那条消息后面
的文本因此找不到归属，直接忽略。

常量：`OUTLINE_PREVIEW_LIMIT = 80`、`OUTLINE_RESPONSE_PREVIEW_LIMIT = 120`、
`OUTLINE_MAX_ENTRIES = 1000`。

文本提取下沉到 `shared/user-frames.ts`：

- 把 `src/components/message-list/rendering.ts:7` 的 `extractUserText` 逻辑搬到
  `shared/user-frames.ts`，命名 `userMessageText(msg): string | null`（保留
  `stripHandles` 与多 text block 拼接语义）；客户端 `extractUserText` 改成薄封装/再导出，
  避免两套实现漂移。
- `userMessagePreview(msg, limit): string | null`：`userMessageText` → `\s+` 折叠 → 截断，
  截断时**先 `trimEnd()` 再加 `…`**，长度不超过 `limit`（DSH 的同一规则）。
  回复侧用同一个 `previewText(parts, limit)` 实现，只是输入换成 assistant 的 text blocks。
- `applyOutlineRow` 内含 `isHumanUserMessage` 判定（已存在于 `shared/user-frames.ts:484`），
  非人类用户帧只走 response 分支。
- **response 的取值规则**：只看 `type === 'assistant'`、`parent_tool_use_id == null`
  且含 `text` block 的行；同一个条目 span 内**后来者替换前者**（DSH 的
  「newest text」语义），而不是拼接。理由：CRW 的 transcript 行以**每 block 一行**为主
  （`server/transcript-sidecar.ts` 的 back-fill 注释明确写了 per-block JSONL 是主导形态），
  拼接会把「Let me look at…」这类过程性前言混进最终回复；取最后一条文本行，
  正好等于该轮最终回答的开头。
- **span 定义**：span 由**人类用户行**切分，切分点是 `entry.seq`（未墓碑）或
  一条墓碑化的人类行（有分隔作用、但没有对应条目）。因此：
  - 未被撤回的问题，span = `(entry.seq, 下一条人类行)`；
  - 被撤回的问题会留下一个**无主 span**，它后面的 assistant 文本归 `ownerSeq`（指向
    墓碑行），找不到条目 → 忽略；
  - 最后一个 span 到 `headSeq`。
  steering 产生的新人类行同样会切断前一条目的 span，于是「被追问打断前」的回复定格在
  前一条目上，语义正确（当时它是那一问的回答）。

**一条人类用户消息 = 一个条目**，不是一轮 = 一个条目。理由：本 UI 是「问题清单」，
steering 的追问也应该各有一条可跳记录；DSH 按 turn 组织是因为它的 rail 导航的是轮次，
语义不同。代价：同轮多问会连续出现多条，属于预期行为。

### 4.2 服务端 fold（`server/session-manager.ts`）

新增：

```ts
async getSessionOutline(id: string): Promise<SessionOutlineSnapshot>
```

实现要点：

1. **取 holder 的方式与 `getTranscriptWindow` 一致**（`getOrCreateTranscript`），
   让冷会话的 outline 请求和尾页请求走同一条 hydrate/ingest 路径，不另造一套加载。
   holder 处于 degraded/rebuild-waiting 时按现有规则返回空清单而不是抛错。
2. 遍历 `TranscriptStore` 的**全部行（含墓碑）**。`TranscriptStore` 只加一个只读迭代方法
   （如 `forEachRow(cb: (row: SeqMessage & { evicted?: boolean }) => void): void`，
   `server/transcript-store.ts`），不在 fold 里反复调 `window()` 分页、也不物化整份副本。
   必须看见墓碑行：`ownerSeq` 的推进不允许跳过被撤回的人类消息（§4.1）。
3. 逐行 `applyOutlineRow(state, row)`（就地）：人类用户行推进 `ownerSeq`、未墓碑时 push
   条目（`seq` 天然升序）；根级含文本 assistant 行只在 `ownerSeq` 对应条目存在时替换其
   `response`（`''` 起步，后到者覆盖）。无变化行不产生写入。
4. 按 `OUTLINE_MAX_ENTRIES` 取最新一截（`slice`，不复制条目对象），
   `omittedCount = totalCount - entries.length`。
5. `asOfSeq = store.headSeq - 1`（`headSeq` 已是「下一条」）；`ownerSeq` 直接取 fold state，
   它可能指向一条已被墓碑的消息——这是刻意的，客户端 tail 追加需要这个真实归属。
6. **缓存**：按 `(generation, headSeq, tombstoneEpoch)` 记忆化（三个字段 `TranscriptStore`
   都已暴露：`generation` / `headSeq` / `tombstoneEpoch`）。全量 fold 只在三者变化时重算；
   每次请求都重算也够快（2000 行 ≈ 亚毫秒级），缓存只是省重复。**不做增量维护**
   （不需要在 `record`/`evict` 上挂钩子），这是本设计刻意压小的复杂度。
7. **墓碑行要能跨重启识别成人类行**：`ownerSeq` 的正确性依赖「墓碑行也知道自己是不是
   human」。内存里 `evict()` 保留了原 msg，没问题；但从 sidecar 重新 hydrate 时，
   墓碑行目前只有 `{ seq, evicted: true }`、没有 msg → 无法判定。需要在墓碑行上多存
   一个 `human?: boolean`（`evict()` 时就能算出，`server/transcript-sidecar.ts` +
   `TranscriptStore.hydrate` 各加一个字段），否则重启后撤回消息后面的 assistant 文本会
   串到上一条目的回复里。旧 sidecar 缺这个字段时按 unknown 处理：**不推进 ownerSeq**，
   宁可少归属也不错误归属。
8. **冷启动的回复预览只会更旧、不会更错**：response 是 span 内最后一条文本行，
   任何被截掉的尾部行只可能出现在 `seq > asOfSeq` 的增量里，由客户端 tail 补齐
   （§4.4），快照本身不需要「等到 turn 结束」才稳定。

### 4.3 路由

`GET /api/sessions/:id/outline`，挂在 `server/routes/sessions.ts` 里 `/messages` 旁边：

- 无参数；不分页（分页交给 §4.4 的客户端 tail 追加，不需要 `afterSeq`）。
- 返回 `SessionOutlineSnapshot`，200。
- 会话不存在 → 404；未加载/未知会话按 `getTranscriptWindow` 现有语义处理。

不新增 WS 帧。这是与 §8.1 的选择配套的：清单是**低频读**，快照走 REST 足够；
实时增量由客户端对已有 `message` 帧调用同一个 `applyOutlineRow`（§4.4）。

### 4.4 客户端状态与同步

**Store**（`src/session-store/`）：

- `ServerMirror.outline: { generation: number; asOfSeq: number; ownerSeq: number | null;
  entries: SessionOutlineEntry[]; totalCount: number; omittedCount: number } | null`
- 两个 action：
  - `OUTLINE_SNAPSHOT`：整体替换（whole-value，含 `ownerSeq`），`generation` 不匹配
    当前窗口世代时丢弃。
  - `OUTLINE_LIVE_ROW`：把一条**持久**行（`{seq, uuid, msg, evicted, generation}`）交给
    共享的 `applyOutlineRow`——既负责追加人类用户条目、推进 `ownerSeq`，也负责替换
    归属条目的 `response`。reducer 侧先浅拷贝 `entries` / `ownerSeq`（以及可能被写
    response 的那个 entry），再就地 apply，保证 store 的发布态引用不可变。
    幂等：按 uuid 去重、按 seq 单调；`seq <= asOfSeq` 的行已落在快照内，整行忽略
    （response 也一样，避免旧快照被尾部行回退）；处理完 `asOfSeq = max(asOfSeq, seq)`。
- `messages-evicted` 的 seq 列表到达时：从 `outline.entries` 里删除同 seq 条目
  （`totalCount` 同步递减；不重排）。**`ownerSeq` 不清除**——若被撤回的是最后一条人类
  消息，它后面的 assistant 文本必须继续找不到归属，而不是串到上一条。
- 世代重置（`transcript-rebased`、clear、generation 变化、mirror reset）→ `outline = null`，
  随后重新拉快照。

**拉取时机**：

1. `SessionSynchronizer.start()` 生命周期里发起 `GET /sessions/:id/outline`，
   与首屏尾页并行；`stop` 使在途请求失效（沿用 run token / AbortController 的现有模式）。
2. `attached`（subscribe / 重连 / 重新 serve）到达时重新拉一次：它携带权威
   `generation/headSeq`，是重新对齐水位最便宜的时机。
3. `transcript-rebased` / clear / generation 不匹配后的 resync 重新拉。

**实时增量**：

- 主消息通道的持久帧 `WsMessage`（带 `seq` + `generation`）到达时，直接
  `OUTLINE_LIVE_ROW`，由共享的 `applyOutlineRow` 决定是追加条目还是替换 response。
  **只喂带 seq 的持久帧**：`stream_event`、thinking token、pump error 等 ephemeral 帧
  没有 seq（协议注释明确「server omits both」），一律忽略，既不会造出伪条目，
  也不会让尚未落盘的半截文本进清单。
  幂等：同 uuid 的重复帧被去重，`seq <= asOfSeq` 整行丢弃。因此多标签页、steering、
  乐观发送后服务端确认的重复广播都安全。这也让**正在流式生成的回复**在每条
  durable assistant 文本行落地时更新（替换而非拼接），和 DSH 的 draft→commit 同构。
- 乐观本地发送**不**入清单（无 seq）；服务端确认帧到达后自然补上。这避免了「乐观条目
  没有锚点」的半状态。

**快照在途的竞态（必须处理）**：`outline === null` 或快照请求在飞时到达的增量帧，
不能直接丢弃——它的 `seq` 可能大于随后落地快照的 `asOfSeq`（快照计算早于该帧），
丢弃就会造成「重连后新问题永久缺失」。规则：

- `outline === null` 时，增量行进 `pendingOutline`（有界，按 seq 去重）；
- `OUTLINE_SNAPSHOT` 落地后，按 seq 升序把 `pendingOutline` 中 `seq > asOfSeq` 的行
  依次 `applyOutlineRow`（用户行推进 owner 并追加、assistant 行补 response），然后清空；
- 同一 generation 内的重拉（`attached` 触发）**保留上一份 entries**直到新快照落地，
  避免菜单闪烁；generation 变化才立即清空。

### 4.5 合并规则（pinned dropdown）

`PinnedUserMessageInfo` 扩为：

```ts
interface PinnedUserMessageInfo {
  id: string          // 加载行：message uuid / 合成 id；仅 outline 行：`seq:<n>`
  uuid: string | null
  seq: number | null  // outline 行必有；加载行可能没有
  text: string        // 仅预览（≤80），不再放全文
  response: string    // 回复预览（≤120），可能为 ''
  index: number | null// 加载行才有，供 ScrollNavigator
  loaded: boolean
}
```

合并（`Chat.tsx` 现在把 `MessageList` 抬上来的列表直接给下拉，改成合并）：

- 基底 = `mirror.outline.entries`（升序，覆盖全量，`response` 直接来自投影）。
- 已加载行按 **uuid** 并入：命中即标记 `loaded` 并补 `index`；
  未命中（uuid 缺失、或服务端清单被截断的极老消息）作为额外条目插入到正确位置
  （有 seq 按 seq，无 seq 追加到对应顺序），其 `response` 为 `''`
  （已加载行不重新 fold response：清单的 response 只有一个来源，避免两份规则漂移）。
- 文本统一用预览：**加载行也不再显示全文**，两者规则一致（§8.2）。
- `activeId` 高亮：加载行走既有 id；仅 outline 行走 `seq:<n>` 虚拟 id，点击按 §4.6 路由。

下拉项的视觉（两行）：

1. 第一行：问题预览（80 字符，单行 clamp，主文本色）；
2. 第二行：回复预览（120 字符，muted，最多两行 clamp）；`response === ''` 时整行不渲染，
   不占位。
3. 列表 `max-height` 从「约 5 行」调整为「约 4 个两行条目」并保持滚动；
   `title` 属性只放问题预览（不放全文，避免超长 attribute）。

`MessageList` 的抬升逻辑保留（它仍提供 `index` 与已加载锚点），但不再作为清单的**唯一**来源；
`onUserMessagesChange` 的 dedup 规则不变。

### 4.6 点击行为

| 条目状态 | 行为 |
|---|---|
| 已加载（有 `index`） | 既有 `ScrollNavigator` 滚到该行（不变） |
| 未加载、有 uuid | 打开**消息预览浮层**：`useMessagePreview(sessionId, { kind: 'uuid', uuid })`，展示目标前后各 20 条（`PREVIEW_LIMIT = 41`）的只读快照 |
| 未加载、uuid 为 null | 不提供跳转；条目仍显示，`title` 提示「Load the transcript to jump」 |

预览浮层的组件现状是内嵌在搜索面板里的 `SessionSearchPreview`
（`src/components/SessionSearchPanel.tsx:168`），需要抽成独立 overlay：
把「target + 关闭」做成 ChatPanel 的一个小状态（与 GitPanel/TasksPanel 同级的 panel overlay），
`SessionSearchPreview` 本身只接收 `target`，不依赖搜索面板。这是 P2 的全部内容，
不碰 transcript 窗口与滚动不变量。

### 4.7 预览与截断语义

- `preview` 只保留**可读的一行**：空白折叠、handle 剥离、≤80 字符、截断加 `…`。
- `response` 同样折叠 + 截断到 120 字符；只取该 span 内**最后一条**含文本的根级
  assistant 行，不拼接、不合并同 response id 的多个 block。理由见 §4.1（per-block 是
  主导存储形态，拼接会把过程性前言混进最终回答）。
- `truncated` / `responseTruncated` 只用于 UI 提示（省略号 / `aria-label`），不承载全文。
- 全文只存在于 transcript。清单是导航器，不是阅读器；这条要写进 changelog，
  因为它改变了现有「下拉显示全文」的行为。
- 图片-only / 空文本的人类消息：`preview = ''`，`applyOutlineRow` 仍产出条目
  （type 是 human），UI 显示 `(image)` / `(empty)` 占位，**条目不丢**。
- 该条目的 span 内还没有 assistant 文本（正在思考 / 只有工具调用）：
  `response = ''`，第二行不渲染；durable assistant 文本行落地后自动补上。

## 5. 边界语义

| 场景 | 语义 |
|---|---|
| `/clear` | `TranscriptStore.reset()` 递增 generation、seq 归零；快照 `generation` 不匹配 → 客户端清空并重拉，得到空清单 |
| ordered-rebuild / `transcript-rebased` | 同 clear：清空 + 重拉（不能把旧 generation 的条目并进新窗口） |
| tombstone / `messages-evicted` | 服务端 fold 遍历全部行（含墓碑）只推进 `ownerSeq`、不出条目；墓碑行带 `human` 标记，重启 hydrate 后仍能正确推进/不推进；客户端按 seq 删除条目但保留 `ownerSeq`。允许清单短暂多于 transcript（帧乱序窗口） |
| refusal-fallback 撤回 | 撤回的人类消息从条目里消失，且它后面的 assistant 文本不再归属任何条目（`ownerSeq` 指向墓碑 → 忽略），不会污染上一个问题的回复预览 |
| compact | 压缩摘要不是人类消息，不产生条目；若压缩驱逐了旧行，墓碑规则已覆盖 |
| fork | 新会话有自己的 seq store 与 generation，清单从自己的日志 fold，不继承父会话清单 |
| resume / hydrate | holder 重新 hydrate 后 fold 全量行；客户端在 `attached` 重拉 |
| steering 用户消息 | 每条人类消息独立成条，有自己的 seq 锚点 |
| degraded / rebuild-waiting | 返回空清单 + 现有 degraded 标记语义；客户端保留上一份快照（不清空），避免闪烁 |
| 会话未加载 | 走与 `/messages` 相同的 holder 获取；失败则 404/错误按现有 REST 约定 |
| 超过 1000 条 | 返回最新 1000 条 + `omittedCount`；UI 在列表顶部显示「N earlier questions hidden」，深历史走搜索弹窗 |

## 6. 测试策略

**shared**

- `userMessagePreview`：空白折叠、80 字符边界（79/80/81）、`trimEnd` 后再加 `…`、
  attachment handle 剥离、多 text block 拼接、`content` 为 string、图片-only → `''`。
- `applyOutlineRow` 的用户行分支：`isHumanUserMessage` 的六条判别梯全部覆盖（tool_result、
  subagent、`<task-notification>`、`<command-name>`、`origin.kind`、fallback）。
- `applyOutlineRow` 的 response 分支：
  - 根级 assistant 文本行 → 归属 `state.ownerSeq` 对应的条目并**替换** response；
  - 同 span 多条文本行 → 后来者胜（不是拼接）；
  - `parent_tool_use_id != null` 的 sidechain assistant → 忽略；
  - 只有 `tool_use` / `tool_result` block 的行 → 忽略；
  - 文本行出现在任何条目之前 / 没有 owner → 忽略；120 字符边界与 `responseTruncated`；
  - **owner 被墓碑**：人类行推进 ownerSeq 但条目不 push → 其后的 assistant 文本忽略，
    绝不串到上一条目（refusal-fallback 回归）。
- **可变性契约**：`applyOutlineRow` 就地修改传入的 state（ownerSeq / push / 写 response 字段），
  测试直接断言「调用前的外部引用能看到变化」，防止误按不可变语义调用。
- **等价性（关键不变量）**：`fold all rows` 与 `snapshot at asOfSeq + apply rows > asOfSeq`
  必须产出**逐字段相同**的 state（entries + ownerSeq；随机行序列 + 随机切点/墓碑，
  property test）。规模控制在 `OUTLINE_MAX_ENTRIES` 以内，否则快照的尾部截断会让两侧
  天然不同（cap 的行为另有单测）。
  这条是防「服务端和客户端两份规则漂移」的总闸，等价于 DSH 的
  「detached readers supply the same definitions」。

**server**

- `getSessionOutline`：人类-only、升序、`asOfSeq = headSeq - 1`；
  墓碑过滤（条目里不出现），但**墓碑行仍推进 `ownerSeq`**（fold 必须看到全部行）；
  墓碑行 `human` 标记跨 hydrate 保留，旧 sidecar 缺字段时按 unknown 不推进；
  response 取最后一条文本行；`ownerSeq` 指向被墓碑的最后一条人类行时照原样下发；
  `OUTLINE_MAX_ENTRIES` 截断与 `omittedCount/totalCount` 的组合；
  generation reset 后为空；hydrate 后与全量 fold 等价；
  缓存失效：record 一条用户消息 / 一条 assistant 文本行 / evict / reset 后，结果必须变
  （`(generation, headSeq, tombstoneEpoch)` 三元组的回归测试）。
- 路由：404、空会话 `{ entries: [], asOfSeq: -1, ownerSeq: null, generation: 0 }`、
  响应形状快照测试。

**client**

- reducer：`OUTLINE_LIVE_ROW` 幂等（同 uuid/同 seq）、用户行乱序仍升序、assistant 行替换
  response、`seq <= asOfSeq` 整行丢弃、generation 不匹配整帧丢弃、`messages-evicted` 删除
  条目但**保留 `ownerSeq`**、rebase/clear 清空；
  **快照竞态**：无快照时到达的行进 pending，快照落地后 `seq > asOfSeq` 按序补放，
  `seq <= asOfSeq` 不重复、不回退 response；快照的 `ownerSeq` 必须一起应用。
- 合并：outline-only 条目 + 已加载行（有 index）→ 顺序、`loaded` 标记、uuid 命中不重复；
  outline 行的 response 不被已加载行覆盖；截断到 1000 条时顶部提示。
- 交互：窗口只装 3 条时下拉仍列 20 条；未生成回复的条目只有一行；
  流式 assistant 文本落地后第二行从无到有、并随最后一条文本行更新；
  点已加载条目调用现有 navigator；点未加载条目打开预览浮层且 `useMessagePreview`
  收到正确 uuid。
- 回归：outline 为 null（旧服务端/请求失败）时，下拉回退到当前窗口派生行为（无 response 行），
  不允许出现空菜单。

**性能**

- 2000 条消息的会话 fold 一次 < 5 ms（bench，非 gating 可先观察）。
- 1000 条清单的 JSON 体积 < 450 KB（含 response 预览）；超过即触发 cap 复检
  （优先把 `OUTLINE_MAX_ENTRIES` 降到 500，而不是砍预览长度——列表的可读性依赖预览）。

## 7. 分期

**P1（本 spec 主体，可独立发布）**：`shared` 提取 + `getSessionOutline` + 路由 +
store 切片 + 同步/合并 + 两行预览列表（问题 80 / 回复 120）。无协议变更，旧客户端零影响。

**P2（同一 PR 或紧随其后）**：未加载条目 → 独立预览浮层（从搜索面板抽出
`SessionSearchPreview` 的 overlay 形态）。

**P3（另立 spec，暂不做）**：真正的 transcript 跳转（`WINDOW_JUMP`：用
`/messages?around=<seq>` 的窗口原子替换 + `oldestSeq/hasOlder` 重锚 + 目标行高亮）。
风险集中在 seq-window 不变量（generation 校验、prepend 锚点、in-flight stale page），
与本案的收益（「看全清单」）无关。触发条件：用户明确要求「点旧问题直接跳到那条」。

**P4（另立 spec，暂不做）**：清单持久化（侧栏冷行或 server 启动预热需要时才做）。
当前不做：holder 已被 `/messages` 请求加载，outline 的 fold 复用同一份内存行，零额外 IO；
持久化只省一次毫秒级 fold，收益不成立。

## 8. 关键取舍

### 8.1 为什么是 REST 快照 + 客户端 tail fold，而不是 WS 投影通道

- CRW 的 per-session WS 是**多通道**结构：主消息通道只收 `SessionLiveFrame`
  （`SDKMessage | WsTranscriptRebased | WsRebuildWaiting`），其它状态各自有
  broadcaster + frame-bridge pull loop（permission、tasks、git、context-usage）。
  新增「outline 通道」意味着：新帧类型、新 broadcaster 缓冲、新 subscriber 集合、
  新 subscriber 的 seed 语义、新断开/重连路径——为一份每轮最多变一次的清单付出
  一整套基础设施。
- 清单是**低频读 + append-only 增量**。快照在 attach 时拿一次，增量本身就是
  主消息通道已有的持久帧，客户端用同一个 `applyOutlineRow` 追加上去即可。
  这与 DSH「log leads, cache follows」同构：权威值来自服务端，客户端只处理水位之后的尾巴。
- 代价：`shared` 必须有一份**双方共用的 fold 实现**（这正是 DSH 要求的「detached readers
  supply the same definitions」）。本设计用 `shared/session-outline.ts` 满足它，而不是
  把整个 reducer fold 搬进 `shared`（那才是 §9 的大重构，不该被这个小需求拖着做）。

### 8.2 为什么是 80 / 120 字符预览

DSH 的 rail 用 50/120 字符预览并明确「loading 前后看到同样的词」。对 CRW 的两行下拉：
全文入口的价值低（点开就是 transcript / 预览），而成本随 prompt 和回复长度进 state 和 DOM。
问题行放宽到 80（中文一句半左右，导航可辨识），回复行沿用 120（三行 clamp 的一行半）。
统一预览让「已加载」和「未加载」两种条目的视觉一致，也让 `OUTLINE_LIVE_ROW` 的 payload
可预测。`title` 属性同样只放预览——避免超长 attribute 进渲染树。

### 8.3 为什么 response 取「最后一条文本行」而不是拼接

CRW 的 transcript 行以 **per-block** 为主（`server/transcript-sidecar.ts` 的 back-fill
注释：`Per-block JSONL lines (the dominant shape)`）。一个回答常常是
「前言 + tool_use + 最终答案」，按 block 落成多行。拼接会把「Let me look at the file…」
这类过程性前言顶到预览最前面，反而遮蔽真正的结论；取 span 内最后一条含文本的根级
assistant 行，等价于「最终答案的开头」。DSH 的 `turn/end` commit 也是同一语义
（the newest text-bearing assistant message）。代价：一个回答若拆成两个 text block，
预览只显示后半段——可接受，因为清单的职责是辨识，不是复述。

### 8.4 为什么按消息而不是按 turn

本 UI 的语义是「我都在这个会话里问过什么」。steering 追问、同一轮多次补充输入，
都应该各自可定位；按 turn 归并会让「清单」变成「轮次列表」，反而少一条可跳记录。
`seq` 锚点天然支持按消息组织；未来若要 turn rail，可在同一条目流上再做分组。

### 8.5 为什么 cap 1000 且显式暴露 `omittedCount`

无上限会让 5000 轮的极端会话产生 MB 级响应和千行 DOM；有上限但不告知，
就回到了「加载不全」的原始体感。显式 `omittedCount` + 顶部文案把「省略」变成
可见、可解释的状态，并指向已有的完整历史搜索弹窗。

## 9. 风险

1. **两套来源的合并漂移**：outline 与 `MessageList` 抬升列表若 dedupe key 不一致，
   会出现重复条目。约束：uuid 是唯一主键；无 uuid 的加载行不并入，只作为额外条目。
2. **`isHumanUserMessage` 的语义漂移**：服务端拿的是 normalized msg，客户端拿的是
   SDK 帧；两侧必须都用 `shared` 的同一个判别函数（现在已共享），
   任何一侧新增判别分支都要同时改 `applyOutlineRow` 的测试。
3. **墓碑与水位**：`asOfSeq` 是分配水位而非可见水位，允许落在墓碑上；
   客户端 `OUTLINE_LIVE_ROW` 必须严格丢弃 `seq <= asOfSeq` 的行，否则重连后会出现
   「旧条目又冒出来」的重复。
4. **response 的归属**：assistant 行只更新 `ownerSeq` 对应的条目；找不到（owner 被墓碑、
   或被 1000 条窗口裁掉、或尚未有任何问题）就忽略。不能退化成「最后一个更小的可见条目」
   ——那会让旧回复串到新问题，或让撤回消息的回复污染上一条。
   快照与 tail 必须传递同一个 `ownerSeq`，否则重连后的第一条 assistant 行会归错。
5. **预览截断引发的误读**：用户可能以为列表里就是全文。缓解：`truncated` 的视觉提示 +
   点击即全文；changelog 明确说明这是行为变更。
6. **旧客户端/旧服务端组合**：新客户端连旧服务端 → 路由 404 → `outline = null` →
   回退到现状（残缺但不崩）。旧客户端连新服务端 → 新路由无人调用，零影响。
7. **冷会话请求放大**：`getSessionOutline` 进入 holder 获取路径，可能触发一次
   transcript load。必须复用 `/messages` 的并发去重（`getTranscriptWindow` 已有的
   reconcile in-flight 机制），否则首屏会多一次 hydrate。

## 11. 修订（2026-12-01）：取消尾部截断

实现后复盘（对照 DSH）：DSH 的 `turnOutline` 是**完整整值数组**，没有 cap；200/500 是 transcript 事件页的预算，不是索引的。CRW 第一版的 1000 条截断属于**语义性丢失**——旧问题不是“还没加载”，而是服务端不返回，下拉只能声称“N earlier questions hidden”，用户只能退回会话搜索。

改动：

- `SessionManager.getSessionOutline` 返回 fold 的**全部** entries；`omittedCount` 恒为 0（字段保留在 wire 上以兼容旧客户端，UI 的 “N earlier hidden” 提示因此永不渲染）。
- 常量 `OUTLINE_MAX_ENTRIES` 删除；`totalCount = entries.length`。
- 实测（合成数据：每条 prompt 原文 400 字符、回复 1200 字符，预览按 80/120 截断）：1000 条 ≈ 290 KiB、fold 5 ms；3000 条 ≈ 874 KiB、fold 17 ms；5000 条 ≈ 1.46 MiB、fold 18 ms（记忆化后每次 attach 只 fold 一次）。典型会话（<1000 prompts）体积在 300 KiB 以内。
- `omittedCount` 若未来做游标分页（`2026-12-01-session-outline-paging-design.md`）可复活为“更早条目数”。
