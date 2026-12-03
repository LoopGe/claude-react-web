# 排队消息移到输入框上方（queued → above-composer）可行性调研

> 2026-11-30。对象：本仓 `claude-react-web`（React 19 + Hono）。问题：会话正在跑 turn 时用户继续发送的
> "排队（queued）"消息，目前作为一个 queued 状态的用户气泡插入 transcript 消息列表；能否改为像 scheduled-send
> 倒计时 chips 那样显示在 composer 上方，等 SDK 真正消费（`message-consumed`）时再进入 transcript？
>
> **方法**：静态源码调研，只读，未修改任何生产代码。所有论断带 `file:line` 引用；未直接读到的事实显式标注
> **[未验证]**。行号以当前工作树（`main`，HEAD `cf80227f`）为准。
>
> **重要前提修正**：任务描述里"服务端立刻把这条用户消息广播进历史 ring 和消息流，客户端把它作为 queued 气泡
> 插入 transcript 底部"的说法，对当前代码**只在部分路径成立**。自 T7b（spec §8.1，queued-not-published）与
> mid-run steering（spec §6）落地后，真正的"排队"消息**早已不进 ring / 不进 seq 空间 / 不走 `message` 广播**，
> 而是走一条独立的 `message-queued` 信号帧，客户端只把它存在 `intent.pendingPlaceholders` 里、在**渲染期**才
> 合并进 transcript。换言之，问题里设想的"方案 B（协议/服务端拆分）"在服务端**基本已经实现**；剩下的 transcript
> 成员身份纯粹是客户端渲染合并的决策。这从根本上改变了工作量评估（见 §4、§5）。

---

## 0. 一句话结论（TL;DR）

**可行，且推荐纯客户端渲染层改动（方案 A）。** 当前真正的排队消息（queued-not-published）在服务端已经与
transcript 解耦——无 ring、无 seq、独立 `message-queued` 帧 + 重连 seed + 撤回 eviction 全套机制齐全
（`server/transcript-writer.ts:266-346`、`server/session-broadcaster.ts:183-192`）。它之所以出现在消息列表里，
仅仅是因为客户端 `buildSnapshot` 在渲染期把 `intent.pendingPlaceholders` 按发送时间合并进了 `items/messages`
（`src/session-store/store.ts:121-136`、`src/session-store/placeholder-placement.ts:39-67`）。把这条合并改成
"过滤掉 `deliveryStatus==='queued'` 的占位符、改由 composer 上方一个新组件从同一个 intent 读取渲染"即可，
服务端、协议、多 tab 一致性、断线重连、撤回、磁盘回放**全部不动**。需要小心的是三个读取合并数组的消费方
（导出 / 搜索 / `countQueuedUserTurns`）和_steered_（`injecting`）消息必须留在 transcript（§4.1 约束清单）。

---

## 1. 现状精确描述：一条 mid-turn 消息从 POST 到 UI 的完整数据流

### 1.1 服务端有三条发送路径，不是一条

`dispatchUserMessage`（`server/session-manager.ts:4633-4747`）是 `send()`/`sendContent()` 的共享尾段，按顺序分流：

1. **Steering 路径（mid-turn 纯文本，默认开）** — `trySteerMessage`（`session-manager.ts:4757-4792`）先尝试。
   条件：全局开关 `defaultConfig.steering`（默认 `true`，`server/config.ts:409`）、provider 有 `enqueueSupplement`、
   纯文本（`isSteerableUserText`）、有 live turn、非 slash 调用（`isSlashInvocation` 排除，`session-manager.ts:4773`）。
   命中后：消息进 supplement 队列（在下一个 tool-hook 边界注入当前 turn），打 `steeredAt` 戳，**立即
   `pushToSession`**（ring + seq + `message` 广播，`session-manager.ts:4790`）。这条消息**从一开始就是 transcript
   的正式成员**，`deliveryStatus`  derives 为 `injecting`，之后经 `message-steered` 帧翻成 `injected` 或 `requeued`。
   **它根本不经过 queued 状态**（见 §5 坑 3）。

2. **Queued-not-published 路径（mid-turn 非 steerable）** — `session-manager.ts:4684-4708`。条件：
   `(pendingTurns > 0 || turnActive) && !handle.awaitingDurableRetry`。命中后：
   - `recordPromptUuid`（记未消费台账条目，`session-manager.ts:4685`）；
   - `stampReceivedAt`（盖服务端接收时刻 = 排队时刻，`session-manager.ts:4688`）；
   - 记 dispatch ledger + `writer.enqueueDispatch(...)`（`session-manager.ts:4693-4707`）。
   - **NO seq、NO ring append、NO `message` 广播**（注释明说，`session-manager.ts:4667-4671`）。
   writer 侧 `enqueueDispatch`（`server/transcript-writer.ts:266-301`）：同步把 op 压入 `this.queued`，
   在 dispatchQueue 上提交一条 `queued-not-published` 持久行（`inputCommit`，`transcript-writer.ts:276`），
   然后 `deps.publishQueued(op)`（`transcript-writer.ts:277`）→ manager 的 `queuedStatusFrame`
   （`session-manager.ts:5301-5310`）塑成 `WsMessageQueued`，经 `pushMessageStatus` 走 **msgstat 通道**
   （`session-manager.ts:4943-4948`）。帧定义 `shared/ws-protocol.ts:607-619`：携带 `uuid` + 完整 public
   `message` payload + `clientOperationId`（发送 tab 去重用）+ `generation`，**无 seq**。

3. **Idle 同步路径** — `session-manager.ts:4710-4746`。`recordPromptUuid` → `handle.enqueueUserMessage(forSdk)`。
   idle 时 SDK 已有 waiter  parked，消费**同步**发生（direct hand-off），`onInputConsumed` 在 enqueue 内部就把
   `consumedAt` 盖到 clone 上；dispatch 把该戳拷回 ring 副本（`session-manager.ts:4729-4730`）再 `pushToSession`
   （`session-manager.ts:4731`）。所以 idle 发送**广播时就带 `consumedAt`**，客户端永远不会把它渲染成 queued
   （`deriveDeliveryStatus` 先判 consumedAt，`src/session-store/normalize.ts:216`）。

`pushToSession`（`session-manager.ts:4839-4858`）= `stampReceivedAt` + `pushBounded(ring)` +
`recordTranscriptFor`（seq 登记）+ 向 `s.subscribers` 广播 + `afterUserMessagePublished`（置
`pendingTurns=1`/`workingSince`，`session-manager.ts:4862-4869`）。**只有 steering 与 idle 路径走它**；
queued-not-published 不走。

### 1.2 排队消息何时"物化"进 transcript

turn 终结时 pump 调 `onTurnSettling`（`server/session-pump.ts:1961`），manager 落点
（`session-manager.ts:12440-12460`）：`drainAndRequeueSteered` 后读 `writer.queuedCount`，>0 则
fire-and-forget `writer.materializeQueued()`。`materializeQueued`（`transcript-writer.ts:310-346`）按
dispatchOrdinal 顺序对每个 op：`appendDurable`（分配 seq + fsync + `message` 广播，`transcript-writer.ts:234-248`）
→ `afterMaterialize`（ring push + lifecycle，`session-manager.ts:4953-4958`）→ `dispatchUser`（provider enqueue，
`session-manager.ts:4925-4932`）。**此刻**排队消息才拿到 seq、进 ring、走正常 `message` 帧。pump 用返回的
`materialized` 计数维持 `pendingTurns=1`，避免背靠背 turn 之间闪 idle（`session-pump.ts:1962-1983`）。

### 1.3 客户端状态机

- **发送 tab（乐观插入）**：`Chat.handleSend` 在 POST 前 `insertUserMessage`
  （`src/components/Chat.tsx:1654`）→ `applyOptimisticUserMessage` 把占位符放进 `intent.pendingPlaceholders`，
  打 `sending:true` + 本地 `receivedAt`（`src/session-store/user-message-lifecycle.ts:45-81`）。POST 返回后
  `ackUserMessage(pendingId, serverUuid, receivedAt)`（`Chat.tsx:1690`）把占位符**重键**到服务端 uuid、去掉
  `sending`、补 `receivedAt`（`user-message-lifecycle.ts:126-221`，保 Map 插入序）。此时 `deriveDeliveryStatus`
  见 `receivedAt` 无 `consumedAt` → `'queued'`（`normalize.ts:220`）。
- **其他 tab**：收到 `message-queued` 帧 → `MESSAGE_QUEUED`（`src/session-sync/session-synchronizer.ts:698-707`）
  → `applyQueuedMessage`（`user-message-lifecycle.ts:92-113`）：以服务端 uuid 为键放一个占位符进 intent，
  **不写 mirror.items**；对发送 tab 自己的乐观占位符按 `clientOperationId` 去重（`user-message-lifecycle.ts:106`）。
- **渲染合并**：`buildSnapshot` 调 `mergePlaceholdersChronologically`（`store.ts:129`）把 intent 占位符按
  `msg.receivedAt`（服务端戳）插进 `items/messages` 的发送时间位置（`placeholder-placement.ts:39-67`）。
  **这是排队气泡出现在消息列表里的唯一原因**——它是渲染期合并，不是 mirror 成员。
- **消费翻转**：`message-consumed` 帧 → `MESSAGE_CONSUMED`（`session-synchronizer.ts:688-696`）→
  `applyMessageConsumed`（`user-message-lifecycle.ts:238-274`）：占位符还在 intent 就走 intent 路径重 derive 成
  `consumed`；否则走 mirror 路径 `stampMessageConsumed`。
- **物化回声**：物化的 `message` 帧（带 seq）→ `WINDOW_LIVE`（`session-synchronizer.ts:509-526`）→
  `applyMessage` 的 echo-merge 按**精确 uuid** 删掉 intent 占位符、把正式 item 追加到 mirror.items 尾部
  （`src/session-store/message-pipeline.ts:93-130`）。气泡从此成为真正的 transcript 行。
- **interrupt 撤回**：`interrupt(cancelQueued)` 服务端 drain host 队列 + `writer.drainQueued()`
  （`session-manager.ts:5030-5040`）+ CLI receipt 取并集，从 ring 移除、记 `withdrawnUuids`、广播
  `messages-withdrawn`（`session-manager.ts:5092-5161`）。客户端 `EVICT_MESSAGES`
  （`session-synchronizer.ts:718-728`）→ `evictMessages` 同时删 mirror item **和** intent 占位符
  （`src/session-store/transcript-log.ts:358-375`，`dropEchoedPlaceholders` `transcript-log.ts:210-222`）。
  queued-not-published 无 ring/seq，所以撤回靠的就是 `messages-withdrawn` 帧删占位符（`session-manager.ts:5083-5091`）。

### 1.4 视觉现状

`deliveryStatus==='queued'` 且非 `sending` 时给气泡根加 `.msg-queued` 类（`src/components/message-list/MessageView.tsx:505-508`），
效果是 `opacity:0.85` 的轻微变暗（`src/styles/chat.css:2127-2129`）；`sending` 是 `opacity:0.75`
（`chat.css:2122-2124`）。**[已验证]** `injecting`/`injected` 这两个状态值存在于类型与 derive 逻辑
（`normalize.ts:213-214`、`src/session-store/types.ts:50`），但当前渲染层**只有 `queued` 驱动视觉**——
MessageView 仅消费 `showQueued`，没有渲染 injecting/injected 的 chip 文本（grep 全 `src/components` 无命中）。
`transcript-rows.ts:88` 注释提到 "queued/processing chip"，但实际行渲染只透传 `deliveryStatus`
（`transcript-rows.ts:417`），无独立 chip 组件。

---

## 2. "queued 状态"的消费者清单（改动约束）

逐一列出当前读取/依赖排队状态的地方。方案 A 必须保证每一项不破。

| # | 消费方 | 位置 | 依赖什么 | 方案 A 影响 |
|---|---|---|---|---|
| 1 | 气泡变暗渲染 | `MessageView.tsx:505-508` + `chat.css:2127` | `item.deliveryStatus==='queued'` | 排队气泡移出列表后此分支对 queued 不再触发；新组件自带样式 |
| 2 | 渲染合并 | `store.ts:121-136` + `placeholder-placement.ts:39-67` | intent 占位符 → items/messages | **核心改动点**：过滤 queued 占位符不进合并 |
| 3 | Stop 撤回计数 | `countQueuedUserTurns` `normalize.ts:228-238` → `Chat.tsx:769` → `Composer.tsx:299-303` | 遍历 **merged `messages`** 数 queued+injecting | 合并数组不再含 queued → 计数会漏；需改读 intent 或保留独立 accessor |
| 4 | 导出 MD/JSON | `Chat.tsx:2195,2203` `exportConversation(messages)` | merged `messages`（含占位符，`placeholder-placement.ts:32-33` 注释明说） | 合并数组不再含 queued → 导出会漏排队消息；需补回 |
| 5 | 搜索 | 服务端索引仅 seq store（`server/session-search-index.ts:4`）；客户端高亮搜 merged rows | 服务端：queued 物化前**本就不被索引**；客户端：占位符是 row 故可搜 | 服务端无变化；客户端若移出列表则排队消息不再被 transcript 内搜索命中（可接受/需决策） |
| 6 | result 清扫保活 | `clearAbandonedPlaceholders` `user-message-lifecycle.ts:326-338` | intent 里 `deliveryStatus==='queued'` 保留 | 读 intent，**不受渲染合并影响** |
| 7 | 物化 echo-merge | `message-pipeline.ts:93-130` | intent 占位符精确 uuid | 读 intent，不受影响 |
| 8 | ack 重键 | `user-message-lifecycle.ts:126-221` | intent 占位符 | 不受影响 |
| 9 | consumed 翻转 | `user-message-lifecycle.ts:238-274` | intent 占位符 / mirror item | 不受影响 |
| 10 | 撤回 eviction | `transcript-log.ts:358-375` | mirror item + intent 占位符 | 不受影响（仍删 intent） |
| 11 | 重连 heal（queued） | msgstat seed `queuedFramesOf` `session-broadcaster.ts:183-192` + `session-manager.ts:5319-5329` | writer.queuedOps → `message-queued` 帧 | 服务端不变；新组件从 intent 读，重连后 MESSAGE_QUEUED 重新填 intent → 自动恢复 |
| 12 | 重连 heal（撤回） | `withdrawnUuids` 合成帧 `session-broadcaster.ts:188-190` | 服务端记忆窗口 | 不变 |
| 13 | 磁盘回放 | `history-reader.ts:614-616` 给 disk prompt 盖 consumedAt | 磁盘 timestamp | 不变（见 §5 坑 1） |
| 14 | 服务端台账/turn 状态 | `promptUuids.c`（`session-manager.ts:8956-8964`）、heal probe（`5191-5196`）、`pendingTurns`（pump `1962-1996`） | 服务端 | 完全不动 |
| 15 | 右键 rewind/discard | `Chat.tsx:1295-1305`（rewind 需 items 里有 uuid + snapshot anchor）、`1246-1248`（discard 需 assistant anchor） | items + anchor | queued 占位符 ack 后有 uuid 但**无 snapshot anchor**（anchor 延迟到消费才捕获，`captureAnchor` `session-manager.ts:4521-4541`）→ rewind 对 queued 本就 disabled；discard 只认 assistant anchor。**移出列表不丢任何可用入口** |
| 16 | 滚动跟随 | 占位符是 transcript row → 计入滚动高度；composer dock 高度经 `bottomStackHeight` RO 发布（`useTranscriptScroll.ts:167-169,759-762`） | row 高度 / dock 高度 | 排队消息高度从 transcript 转移到 dock；dock 高度变化已有 RO 机制处理（WorkingBubble/TodoChecklist 同路径） |
| 17 | fork/resume ring seed | `preseedForkTranscript` 读 reconciled seq store（`session-manager.ts:10829-10846`） | seq store | queued-not-published 物化前**本就不在 seq store**，fork seed 不含它；渲染改动不影响 |

**关键观察**：约束 #3/#4/#5 都读 `buildSnapshot` 的合并数组，是方案 A 唯一需要额外处理的消费方；
#6–#14 全部读 intent 或服务端，与渲染合并解耦，天然不受影响。这正是"单一 writer + 渲染层分离"架构的红利。

---

## 3. 现成先例：scheduled-send chips 的架构

### 3.1 数据来源与渲染位置

- **数据**：`useScheduledSends`（`src/hooks/useScheduledSends.ts`）——**纯 REST 轮询，无 WS 帧**。
  初始 `GET /sessions/:id/schedules`（`useScheduledSends.ts:49`），有 pending/deferred 行时每 3s 轮询
  （`POLL_MS=3000`，`useScheduledSends.ts:24,97-101`），fire time 越过立即 reconcile
  （`useScheduledSends.ts:111-120`）。状态机 pending/deferred/failed/sent 由服务端权威。
- **渲染**：Composer 把 chips 推进 `composerRows` 数组（`src/components/Composer.tsx:987-1038`），
  容器 `.scheduled-sends`（`flex-wrap`，`src/styles/chat.css:1719-1724`），位于 textarea **上方**
  （`chat.css:1253` 给 `.composer-main .scheduled-sends` 加 `padding-top`）。pending 倒计时 chip + ×、
  deferred 琥珀 chip、failed 红 chip + dismiss。
- **布局**：Composer 整体被 portal 进 MessageList 的 bottom-overlay stack（`dockSlot`，
  `src/components/Chat.tsx:2502-2584`），与 WorkingBubble/TodoChecklist 同一 mount 路径，浮在 transcript 之上、
  消息在其后滚动。dock 高度由 ResizeObserver 发布成 `bottomStackHeight`（`useTranscriptScroll.ts:167-169`），
  transcript 滚动 padding 据此调整。**所以"composer 上方加一行"已有完整的高度→滚动联动机制，无需新造。**

### 3.2 与 queued 消息的关键差异

| 维度 | scheduled-send | queued-not-published 消息 |
|---|---|---|
| 服务端形态 | 内存定时器（不跨重启持久），独立 REST CRUD | 持久 writer 行（`queued-not-published`）+ dispatch ledger，跨重启可恢复 |
| 推送 | 无 WS，客户端 3s 轮询 | WS `message-queued` 帧 + 重连 seed（`session-broadcaster.ts:183-192`） |
| 消费语义 | 到点经 `sm.send/sendContent` 发出，转成正常消息 | turn 终结物化（seq+ring+广播+enqueue），`message-consumed` 翻 consumed |
| 撤回 | `DELETE /schedules/:id` | `interrupt(cancelQueued)` → `messages-withdrawn` → EVICT |
| 客户端存储 | hook 本地 `useState` | session-store `intent.pendingPlaceholders`（跨组件共享、reducer 管理） |

**结论**：可复用的是 **chip 容器/布局/高度联动**（`.scheduled-sends` 那套 composerRow + dock portal + RO），
**不可复用的是数据源**——queued 消息已有比轮询更丰富的 WS 生命周期与 store 集成，新组件应直接读
`intent.pendingPlaceholders`（经 `useSessionSelector` 一类稳定 selector），而不是再搞一套轮询。

---

## 4. 可行方案

### 4.1 方案 A（推荐）：纯客户端渲染层重定位

**思路**：数据流完全不动。改 `buildSnapshot` 的渲染合并——把 `deliveryStatus==='queued'` 的占位符从
`mergePlaceholdersChronologically` 的输入里滤掉（`store.ts:129` / `placeholder-placement.ts`），使它们不再进
`items/messages`；新增一个 composer 上方组件（仿 `.scheduled-sends`，作为一个新的 `composerRows` 条目），
从同一个 `intent.pendingPlaceholders` 读 queued 条目渲染成 chip/卡片。物化回声照旧把正式 item 追加进 transcript
（`message-pipeline.ts:93-130`），chip 因 intent 占位符被删而自然消失——"consumed 后回到列表"自动成立。

**对约束清单逐项**：
- #1 渲染：queued 气泡不再进列表，新组件自渲染；`.msg-queued` 分支对 queued 自然不触发。
- #2 合并：核心改动，单点（`store.ts`/`placeholder-placement.ts`）。
- #3 Stop 计数：`countQueuedUserTurns` 改读 intent 占位符（或保留一个含 queued 的独立 accessor 供计数/导出用）。
  注意它现在同时数 `injecting`（`normalize.ts:230-235`），steered 仍在 merged messages 里，所以计数源要拆成
  "merged 里的 injecting + intent 里的 queued"两部分，或统一改读一个保留全量的 accessor。
- #4 导出：`exportConversation(messages)` 需补回 queued 占位符（否则导出丢排队消息）。最干净的做法是保留一个
  "全量合并" accessor 专供导出/计数，渲染用的 `items` 走过滤版——避免在导出侧堆条件分支。
- #5 搜索：服务端无变化（queued 物化前本就不索引）；客户端 transcript 内搜索不再命中排队消息——产品决策点，
  可接受（排队消息尚未成为对话历史）或在新组件内支持高亮。
- #6–#14：全部读 intent/服务端，**零改动**。
- #15 右键：queued 本就无 rewind anchor、discard 只认 assistant，移出列表不丢可用入口（§2 #15）。
- #16 滚动：高度从 transcript 移到 dock，RO 机制已处理（§3.1）。
- #17 fork/resume：queued 本就不在 seq store，无影响。

**多 tab 一致性**：服务端不变，`message-queued` 仍广播给所有 tab，各 tab 的 intent 各自填占位符、各自渲染到
composer 上方——一致。发送 tab 的乐观占位符与 `clientOperationId` 去重逻辑（`user-message-lifecycle.ts:106`）不动。

**断线重连**：msgstat seed 重发 `message-queued`（`session-broadcaster.ts:183-192`）→ intent 重新填 → 新组件
重新渲染。撤回的合成 `messages-withdrawn` 帧照旧 evict intent。无需新协议。

**撤回**：`EVICT_MESSAGES` 删 intent 占位符（`transcript-log.ts:363-367`）→ 新组件的 chip 消失。复用现有机制。

**磁盘回放兼容性**：磁盘 prompt 带 consumedAt（`history-reader.ts:614-616`），derive 为 consumed 而非 queued，
不会被新组件误收。物化后的消息走正常 seq 回放。无兼容问题。

**工作量/风险**：低–中。改动集中在 `store.ts` 合并 + 一个新 composer 组件 + 计数/导出 accessor 调整。
风险点是 #3/#4 两个读合并数组的消费方容易漏改（导致 Stop 计数偏小、导出丢消息），需测试覆盖
（`queued-placeholder-sweep.test.ts`、`user-message-lifecycle.test.ts`、`placeholder-placement.test.ts` 已有基础）。
符合 CLAUDE.md"优先架构性修复、单一 writer、不堆条件分支"——intent 已是排队消息的单一 owner，渲染分叉是
干净的单点决策，而非到处加 guard。

### 4.2 方案 B：协议/服务端独立通道

**思路**（任务原设想）：queued 消息不进 ring/消息通道，走独立 channel，consumed 后才进 transcript。

**评估**：**服务端这一步已经做完了**——queued-not-published 就是"不进 ring/seq/消息通道、走独立 msgstat 信号帧"
（§1.1 路径 2、`transcript-writer.ts:266-301`、`ws-protocol.ts:607-619`）。再拆一个全新 channel 是重复造轮子，
且会破坏现有的重连 seed / 撤回 / 物化 / crash-recovery 全套已验证机制。客户端侧"consumed 后才进 transcript"
也已是事实（占位符在 intent，物化回声才写 mirror.items）。**方案 B 的剩余实质内容就是方案 A 的渲染合并改动**。
因此 B 不作为独立方案推荐——它收敛到 A。若硬要再加服务端改动（例如把 `message-queued` 升级成带独立 subscribe
的胖通道），只会增加协议面与多 tab 同步复杂度，无收益。

---

## 5. 推荐与已知坑

**推荐方案 A**，理由：服务端已把排队消息与 transcript 解耦（无 ring/seq、独立信号帧、重连 seed、撤回 eviction
齐全），transcript 成员身份纯由客户端渲染合并决定（`placeholder-placement.ts`）。重定位渲染是单点、低风险的
架构性改动，天然继承多 tab/重连/撤回/磁盘回放的正确性，无需触碰协议。steered（`injecting`）消息留在 transcript。

**已知坑**：

1. **receivedAt-无-consumedAt 会永久 queued**——这是 CLAUDE.md 点名的坑，但当前代码已在两条路径堵住：
   - 磁盘回放：`history-reader.ts:614-616` 给顶层 disk prompt 用 timestamp 盖 `consumedAt`，derive 不会误判 queued。
   - live：`onInputConsumed` 后向 uuid 扫描盖 ring 副本（`session-manager.ts:8978-8984`）+ idle direct-hand-off
     把戳拷回（`session-manager.ts:4729-4730`）。seq store 挂的是**同一对象引用**（`server/transcript-store.ts:130-140`
     `record` 把 `msg` 挂在条目上），故 live page 读自带戳；sidecar 行在 append 时快照、可能早于消费，
     reconcile 的 lifecycle 合并负责把 delivery 戳并到 canonical（`server/transcript-reconcile.ts:337-363`，
     canonical 磁盘值优先）。**[未验证]** sidecar 上 consumedAt 的精确持久化时机（`commitLifecycle`
     `transcript-writer.ts:253` 已定义但 grep 无生产调用点）未完全追到底；不影响方案 A（渲染改动不碰持久化），
     但若未来动持久化需先补这条日志实测。
   - 对方案 A 的意义：新组件**只收 `deliveryStatus==='queued'`**，consumed/disk 消息天然排除，不会把历史消息
     误渲染成排队 chip。

2. **EVICT_MESSAGES 机制复用**——撤回已同时删 mirror item 与 intent 占位符（`transcript-log.ts:358-375`）。
   方案 A 下 chip 读 intent，撤回删 intent → chip 消失，无需新 eviction 路径。

3. **steering / MESSAGE_STEERED 绕过 queued**——mid-turn 纯文本默认走 steering（`config.ts:409` 默认 true），
   `trySteerMessage`（`session-manager.ts:4757-4792`）立即 pushToSession，是正式 ring/seq 成员，状态
   `injecting`→`injected`/`requeued`，**从不经过 queued**。只有非 steerable（图片/文件/slash/steering 关/
   非 steering provider）才走 queued-not-published。`requeued` 的 steered 消息会落回正常 queued→consumed 流
   （`normalize.ts:209-215`、`session-manager.ts:8920-8937`）。**方案 A 必须只移动 `queued`，保留 `injecting`/
   `injected` 在 transcript**——它们是当前 turn 的一部分，移到 composer 上方会割裂对话语义。`countQueuedUserTurns`
   同时数 queued+injecting（`normalize.ts:230-235`），改计数源时勿丢 injecting。

4. **导出/搜索/计数读合并数组**——方案 A 唯一的实质风险面（§2 #3/#4/#5）。建议保留一个"全量合并" accessor
   供导出/计数，渲染 `items` 走过滤版，单点分叉而非各处加 guard。

5. **native provider 同语义，方案 provider 无关**——native 经 host adapter 暴露同样的
   `enqueueUserMessage`/`onUserMessageConsumed`（`server/providers/native-host-frame-adapter.ts:845-894`，
   `echoesUserPrompts:false` `:888`）与 `enqueueSupplement`（`:950`）；消费回调统一落到 manager
   `onInputConsumed`（`session-manager.ts:4010,13078`）。native 的 `awaitingDurableRetry` 暂停态会让 mid-turn
   send 落回同步路径而非 queued-not-published（`session-manager.ts:4684`、`native-session.ts:619-628`），
   这是已有的正确分支。native 日志在消费时才持久化 user turn（`native-session.ts:633-640` receivedAt map
   注释：drained turn 不持久化），故 native 磁盘回放不含排队消息。方案 A 纯客户端，对两 provider 一致生效。

---

## 6. 关键文件索引（绝对路径）

服务端：
- `D:\codes\claude-react-web\server\session-manager.ts` — dispatchUserMessage(4633)、trySteerMessage(4757)、
  pushToSession(4839)、writerFor(4898)、interrupt 撤回(4995-5210)、queuedStatusFrame(s)(5301,5319)、
  onInputConsumed(8939)、onSupplementDelivered(8871)、requeueSteeredLeftovers(8920)、captureAnchor(4521)、
  onTurnSettling 落点(12440)。
- `D:\codes\claude-react-web\server\transcript-writer.ts` — enqueueDispatch(266)、materializeQueued(310)、
  drainQueued(366)、queuedOps(361)、appendDurable(234)。
- `D:\codes\claude-react-web\server\session-broadcaster.ts` — subscribeMessageStatus + seed(177-193)。
- `D:\codes\claude-react-web\server\session-pump.ts` — onTurnSettling/materialized/pendingTurns(1951-1996)。
- `D:\codes\claude-react-web\server\history-reader.ts` — disk consumedAt 盖章(614-616)。
- `D:\codes\claude-react-web\server\transcript-store.ts` — record 同对象引用(130-140)。
- `D:\codes\claude-react-web\server\transcript-reconcile.ts` — lifecycle 合并(337-363)。
- `D:\codes\claude-react-web\server\session-search-index.ts` — 索引仅 seq store(4)。
- `D:\codes\claude-react-web\server\config.ts` — steering 默认 true(409)。
- `D:\codes\claude-react-web\server\providers\native-host-frame-adapter.ts` — enqueue/consume/supplement(845-950)。
- `D:\codes\claude-react-web\server\providers\native\native-session.ts` — durableRetryPaused(619-628)、receivedAt map(633-640)。
- `D:\codes\claude-react-web\shared\ws-protocol.ts` — WsMessageConsumed(534)、WsMessagesWithdrawn(564)、
  WsMessageSteered(582)、WsMessageQueued(607)。

客户端：
- `D:\codes\claude-react-web\src\session-store\store.ts` — buildSnapshot 渲染合并(121-136)。
- `D:\codes\claude-react-web\src\session-store\placeholder-placement.ts` — 按发送时间合并占位符(39-67)。
- `D:\codes\claude-react-web\src\session-store\user-message-lifecycle.ts` — applyQueuedMessage(92)、
  ackUserMessage(126)、applyMessageConsumed(238)、clearAbandonedPlaceholders(326)。
- `D:\codes\claude-react-web\src\session-store\message-pipeline.ts` — echo-merge(93-130)。
- `D:\codes\claude-react-web\src\session-store\transcript-log.ts` — evictMessages(358)、dropEchoedPlaceholders(210)。
- `D:\codes\claude-react-web\src\session-store\normalize.ts` — deriveDeliveryStatus(203)、countQueuedUserTurns(228)。
- `D:\codes\claude-react-web\src\session-store\reducer.ts` — MESSAGE_QUEUED/CONSUMED/STEERED/EVICT(166-213)。
- `D:\codes\claude-react-web\src\session-sync\session-synchronizer.ts` — message-queued(698)、consumed(688)、
  withdrawn(718)、steered(709)、message/WINDOW_LIVE(509)。
- `D:\codes\claude-react-web\src\components\message-list\MessageView.tsx` — showQueued(505-508)。
- `D:\codes\claude-react-web\src\components\Composer.tsx` — scheduled chips(987-1038)、queueNote(299-303)。
- `D:\codes\claude-react-web\src\components\Chat.tsx` — queuedCount(769)、dock portal(2502-2584)、
  右键 rewind/discard(2151-2189)、乐观发送(1631-1690)、isRewindableUserMessage(1295)。
- `D:\codes\claude-react-web\src\hooks\useScheduledSends.ts` — REST 轮询先例(全文)。
- `D:\codes\claude-react-web\src\components\message-list\useTranscriptScroll.ts` — bottomStackHeight(167,759)。
- `D:\codes\claude-react-web\src\styles\chat.css` — msg-queued(2127)、scheduled-sends(1719)。